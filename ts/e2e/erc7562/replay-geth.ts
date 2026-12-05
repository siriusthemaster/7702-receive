// ERC-7562 replay against the eth-infinitism reference bundler in safe mode with geth's native
// erc7562Tracer (the bundler's primary validation path, ERC7562Parser.requireCompliance).
//
// geth cannot fork Sepolia, so for each handleOps tx we:
//   1. fork Sepolia with anvil at block-1 and collect a prestateTracer snapshot of every account/slot the
//      original handleOps (incl. its EIP-7702 authorization) and the bundler's own entity lookups touch;
//   2. write that snapshot as the alloc of a geth --dev genesis with chainId 11155111 and the fork block's
//      timestamp (so paymaster validUntil windows are judged as they were);
//   3. run the reference bundler (safe mode, no --unsafe) on that geth and eth_sendUserOperation the exact
//      original signed op, then ask it to bundle.
// STAKE_PM=1 additionally marks the paymaster as staked in the genesis (EntryPoint deposit struct).
//
//   npx tsx e2e/erc7562/replay-geth.ts [A|B|C ...]
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { writeFileSync, readFileSync, statSync, mkdirSync, createWriteStream, rmSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient, http, decodeFunctionData, encodeFunctionData, parseAbi, slice, size, hexToBigInt, toHex,
  keccak256, encodeAbiParameters, pad, type Hex, type Address,
} from "viem";
import { recoverAuthorizationAddress } from "viem/utils";

const HERE = dirname(fileURLToPath(import.meta.url));
const FORK_RPC = process.env.FORK_RPC ?? "https://rpc.sepolia.ethpandaops.io"; // needs historical state (publicnode prunes after ~128 blocks)
const TOOLS = process.env.ERC7562_TOOLS ?? "/workspace/vit/erc7562-tools";
const REF_DIR = process.env.REF_BUNDLER_DIR ?? join(TOOLS, "ei-bundler");
const GETH = process.env.GETH_BIN ?? join(TOOLS, "bin/geth");
const ANVIL = process.env.ANVIL_BIN ?? `${process.env.HOME}/.foundry/bin/anvil`;
const STAKE_PM = !!process.env.STAKE_PM;
const EP = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108" as Address;
const BUNDLER_EOA = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"; // "test test ... junk" account 0 (local only)
const OPS: Record<string, Hex> = {
  A: "0xf0f6d3df4fa49f9209bd2baefe04dd50ae5ef6d11df0b9885e7163fad60df606",
  B: "0xd157e5854a131e5eb5fde5720d15e305569dc24bec316c8676d4d64574ca5c75",
  C: "0x0501594b0e4e69848db78496262de3a2e5d72e27b206df8535552133d9fd451e",
};
const abi = parseAbi([
  "function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops, address beneficiary)",
  "function getDepositInfo(address) view returns ((uint256 deposit,bool staked,uint112 stake,uint32 unstakeDelaySec,uint48 withdrawTime))",
  "function senderCreator() view returns (address)",
  "function balanceOf(address) view returns (uint256)",
]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function rpc(url: string, method: string, params: unknown[]) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await r.json()) as { result?: any; error?: { code: number; message: string; data?: unknown } };
}
async function waitRpc(url: string, method = "eth_chainId", tries = 240, proc?: ChildProcess) {
  for (let i = 0; i < tries; i++) {
    if (proc && proc.exitCode !== null) throw new Error(`process for ${url} exited with ${proc.exitCode}`);
    try { const r = await rpc(url, method, []); if (r.result !== undefined) return; } catch {}
    await sleep(500);
  }
  throw new Error(`no rpc at ${url}`);
}
const kill = (p?: ChildProcess) => { try { p?.kill("SIGTERM"); } catch {} };
const hexn = (v: bigint | number) => toHex(v);
// every ERC-7562 violation the reference parser finds for one op (local diagnostic patch prints them)
function violationsIn(logPath: string, from: number) {
  const txt = readFileSync(logPath, "utf8").slice(from);
  const m = txt.match(/ERC7562_ALL_VIOLATIONS (\[.*\])/);
  if (!m) return undefined;
  return (JSON.parse(m[1]!) as any[]).map((v) => ({ rule: v.rule, entity: v.entity, description: v.description }));
}

const sl = (h: Hex, a: number, b?: number) => slice(h, a, b) as Hex;

function unpack(op: any, auth?: any) {
  const f = size(op.initCode) >= 20 ? sl(op.initCode, 0, 20) : null;
  const u: any = {
    sender: op.sender, nonce: hexn(op.nonce),
    factory: f, factoryData: f ? (size(op.initCode) > 20 ? sl(op.initCode, 20) : "0x") : null,
    callData: op.callData,
    verificationGasLimit: hexn(hexToBigInt(sl(op.accountGasLimits, 0, 16))),
    callGasLimit: hexn(hexToBigInt(sl(op.accountGasLimits, 16, 32))),
    preVerificationGas: hexn(op.preVerificationGas),
    maxPriorityFeePerGas: hexn(hexToBigInt(sl(op.gasFees, 0, 16))),
    maxFeePerGas: hexn(hexToBigInt(sl(op.gasFees, 16, 32))),
    paymaster: null, paymasterVerificationGasLimit: null, paymasterPostOpGasLimit: null, paymasterData: null,
    signature: op.signature,
  };
  if (size(op.paymasterAndData) >= 52) {
    u.paymaster = sl(op.paymasterAndData, 0, 20);
    u.paymasterVerificationGasLimit = hexn(hexToBigInt(sl(op.paymasterAndData, 20, 36)));
    u.paymasterPostOpGasLimit = hexn(hexToBigInt(sl(op.paymasterAndData, 36, 52)));
    u.paymasterData = size(op.paymasterAndData) > 52 ? sl(op.paymasterAndData, 52) : "0x";
  }
  // reference-bundler convention: a bare 7702 marker is factory "0x7702" with no factoryData (it re-pads to 20 bytes
  // when packing, so the userOpHash is unchanged)
  if (f && f.toLowerCase() === "0x7702000000000000000000000000000000000000" && size(op.initCode) === 20) { u.factory = "0x7702"; delete u.factoryData; }
  if (auth) u.eip7702Auth = { address: auth.address, chainId: hexn(auth.chainId), nonce: hexn(auth.nonce), r: hexn(hexToBigInt(auth.r)), s: hexn(hexToBigInt(auth.s)), yParity: hexn(auth.yParity) }; // geth wants r/s as quantities (no leading zeros)
  return u;
}

type Pre = Record<string, { balance?: string; nonce?: number; code?: string; storage?: Record<string, string> }>;
function merge(into: Pre, add: Pre) {
  for (const [a, v] of Object.entries(add)) {
    const k = a.toLowerCase();
    const cur = (into[k] ??= {});
    if (v.balance !== undefined) cur.balance = v.balance;
    if (v.nonce !== undefined) cur.nonce = v.nonce;
    if (v.code !== undefined) cur.code = v.code;
    if (v.storage) cur.storage = { ...(cur.storage ?? {}), ...v.storage };
  }
}

async function replay(label: string, hash: Hex, idx: number) {
  const sep = createPublicClient({ transport: http(FORK_RPC) });
  const tx: any = await sep.getTransaction({ hash });
  const rcpt = await sep.getTransactionReceipt({ hash });
  const forkBlock = rcpt.blockNumber - 1n;
  const fb = await sep.getBlock({ blockNumber: forkBlock });
  const { args } = decodeFunctionData({ abi, data: tx.input });
  const op = (args[0] as any[])[0];
  let auth: any;
  for (const a of tx.authorizationList ?? []) {
    if ((await recoverAuthorizationAddress({ authorization: a })).toLowerCase() === op.sender.toLowerCase()) auth = a;
  }
  const userOp = unpack(op, auth);
  const logDir = join(HERE, "logs"); mkdirSync(logDir, { recursive: true });
  const out: any = { label, tx: hash, block: Number(rcpt.blockNumber), forkBlock: Number(forkBlock), forkTime: Number(fb.timestamp),
    sender: op.sender, paymaster: userOp.paymaster, eip7702Auth: !!auth, paymasterStakedInReplay: STAKE_PM && !!userOp.paymaster };
  const anvilPort = 8660 + idx, gethPort = 8690 + idx, bPort = 4360 + idx;
  const anvilUrl = `http://127.0.0.1:${anvilPort}`, gethUrl = `http://127.0.0.1:${gethPort}`, bUrl = `http://127.0.0.1:${bPort}/rpc`;
  let anvil: ChildProcess | undefined, geth: ChildProcess | undefined, bundler: ChildProcess | undefined;
  try {
    // ---- 1. prestate snapshot on an anvil fork at block-1
    anvil = spawn(ANVIL, ["--fork-url", FORK_RPC, "--fork-block-number", String(forkBlock), "--port", String(anvilPort), "--hardfork", "prague", "--silent", "--no-rate-limit"], { stdio: "ignore" });
    await waitRpc(anvilUrl, "eth_chainId", 240, anvil);
    const pre: Pre = {};
    const trace = async (call: any) => {
      const r = await rpc(anvilUrl, "debug_traceCall", [call, "latest", { tracer: "prestateTracer" }]);
      if (r.error) throw new Error(`prestate: ${r.error.message}`);
      merge(pre, r.result);
    };
    const handleOpsCall: any = { from: tx.from, to: EP, data: tx.input, gas: hexn(tx.gas) };
    if (tx.authorizationList?.length) handleOpsCall.authorizationList = tx.authorizationList.map((a: any) => ({ ...a, chainId: hexn(a.chainId), nonce: hexn(a.nonce), yParity: hexn(a.yParity) }));
    await trace(handleOpsCall);
    // same handleOps with the bundler's simulation shape (from=0, beneficiary=0)
    await trace({ ...handleOpsCall, from: "0x0000000000000000000000000000000000000000", data: encodeFunctionData({ abi, functionName: "handleOps", args: [args[0] as any, "0x0000000000000000000000000000000000000000"] }) });
    for (const who of [op.sender, userOp.paymaster, userOp.factory].filter((x) => x && x.length === 42 && x !== "0x7702000000000000000000000000000000000000")) {
      await trace({ to: EP, data: encodeFunctionData({ abi, functionName: "getDepositInfo", args: [who] }) });
    }
    await trace({ to: EP, data: encodeFunctionData({ abi, functionName: "senderCreator" }) });
    const preHandle = await rpc(anvilUrl, "eth_getCode", [op.sender, "latest"]);
    out.senderCodeBefore = preHandle.result;
    // ---- 2. genesis for geth --dev
    const alloc: Record<string, any> = {};
    for (const [a, v] of Object.entries(pre)) {
      alloc[a] = { balance: v.balance ?? "0x0", ...(v.nonce ? { nonce: hexn(v.nonce) } : {}), ...(v.code && v.code !== "0x" ? { code: v.code } : {}), ...(v.storage ? { storage: v.storage } : {}) };
    }
    alloc[BUNDLER_EOA.toLowerCase()] = { balance: hexn(100n * 10n ** 18n) };
    if (STAKE_PM && userOp.paymaster) {
      // DepositInfo {uint256 deposit; bool staked; uint112 stake; uint32 unstakeDelaySec; uint48 withdrawTime} at deposits[pm] (slot 0 mapping)
      const base = hexToBigInt(keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [userOp.paymaster, 0n])));
      const packed = 1n | ((10n ** 18n) << 8n) | (86400n << 120n); // staked=1, stake=1 ETH, unstakeDelay=1 day
      const epK = EP.toLowerCase();
      alloc[epK].storage = { ...(alloc[epK].storage ?? {}), [pad(toHex(base + 1n))]: pad(toHex(packed)) };
    }
    const genesis = {
      config: {
        chainId: 11155111, homesteadBlock: 0, eip150Block: 0, eip155Block: 0, eip158Block: 0, byzantiumBlock: 0,
        constantinopleBlock: 0, petersburgBlock: 0, istanbulBlock: 0, muirGlacierBlock: 0, berlinBlock: 0, londonBlock: 0,
        arrowGlacierBlock: 0, grayGlacierBlock: 0, mergeNetsplitBlock: 0, shanghaiTime: 0, cancunTime: 0, pragueTime: 0, osakaTime: 0,
        terminalTotalDifficulty: 0, depositContractAddress: "0x7f02c3e3c98b133055b8b348b2ac625669ed295d",
        blobSchedule: {
          cancun: { target: 3, max: 6, baseFeeUpdateFraction: 3338477 },
          prague: { target: 6, max: 9, baseFeeUpdateFraction: 5007716 },
          osaka: { target: 6, max: 9, baseFeeUpdateFraction: 5007716 },
        },
      },
      nonce: "0x0", timestamp: hexn(fb.timestamp), extraData: "0x", gasLimit: hexn(fb.gasLimit), difficulty: "0x0",
      mixHash: "0x" + "00".repeat(32), coinbase: "0x" + "00".repeat(20), baseFeePerGas: hexn(fb.baseFeePerGas ?? 1n),
      number: "0x0", gasUsed: "0x0", parentHash: "0x" + "00".repeat(32), alloc,
    };
    const dataDir = join("/tmp", `erc7562-geth-${label}`);
    if (existsSync(dataDir)) rmSync(dataDir, { recursive: true, force: true }); // our own scratch dir under /tmp
    mkdirSync(dataDir, { recursive: true });
    const gfile = join(logDir, `genesis-${label}.json`);
    writeFileSync(gfile, JSON.stringify(genesis, null, 1));
    execFileSync(GETH, ["--datadir", dataDir, "init", gfile], { stdio: "ignore" });
    out.allocAccounts = Object.keys(alloc).length;
    kill(anvil); anvil = undefined;
    const gethLog = createWriteStream(join(logDir, `geth-${label}.log`));
    geth = spawn(GETH, ["--dev", "--datadir", dataDir, "--http", "--http.port", String(gethPort), "--http.api", "eth,net,web3,debug,txpool",
      "--port", "0", "--authrpc.port", String(gethPort + 100), "--nodiscover", "--maxpeers", "0", "--rpc.gascap", "0", "--verbosity", "3"], { stdio: ["ignore", "pipe", "pipe"] });
    geth.stdout!.pipe(gethLog); geth.stderr!.pipe(gethLog);
    await waitRpc(gethUrl, "eth_chainId", 240, geth);
    out.gethChainId = Number((await rpc(gethUrl, "eth_chainId", [])).result);
    out.gethLatest = (await rpc(gethUrl, "eth_getBlockByNumber", ["latest", false])).result?.timestamp;
    // ---- 3. reference bundler, safe mode, native erc7562Tracer
    const cfg = join(logDir, `ref-geth-config-${label}.json`);
    writeFileSync(cfg, JSON.stringify({
      chainId: 11155111, gasFactor: "1", port: String(bPort), privateApiPort: String(bPort + 100), network: gethUrl, entryPoint: EP,
      beneficiary: BUNDLER_EOA, minBalance: "0", mnemonic: join(REF_DIR, "packages/bundler/localconfig/mnemonic.txt"),
      maxBundleGas: 30e6, minStake: "1", minUnstakeDelay: 0, autoBundleInterval: 0, autoBundleMempoolSize: 0, debugRpc: true,
    }, null, 2));
    const bLogPath = join(logDir, `ref-geth-${label}.log`);
    const bLog = createWriteStream(bLogPath);
    bundler = spawn("node", [join(REF_DIR, "packages/bundler/dist/src/exec.js"), "--config", cfg], {
      cwd: join(REF_DIR, "packages/bundler"),
      env: { ...process.env, FAKE_NOW_MS: String(Number(fb.timestamp) * 1000), NODE_OPTIONS: `--import ${join(HERE, "fake-now.mjs")}`, DEBUG: process.env.DEBUG ?? "aa.*" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    bundler.stdout!.pipe(bLog); bundler.stderr!.pipe(bLog);
    await waitRpc(bUrl, "eth_supportedEntryPoints", 240, bundler);
    await sleep(300);
    const off = statSync(bLogPath).size;
    const sent = await rpc(bUrl, "eth_sendUserOperation", [userOp, EP]);
    out.send = sent.error ? { error: sent.error } : { userOpHash: sent.result };
    await sleep(500);
    out.violations = violationsIn(bLogPath, off);
    if (sent.result) {
      out.bundleNow = await rpc(bUrl, "debug_bundler_sendBundleNow", []);
      for (let i = 0; i < 20; i++) {
        const r = await rpc(bUrl, "eth_getUserOperationReceipt", [sent.result]);
        if (r.result) { out.receipt = { success: r.result.success, actualGasUsed: Number(r.result.actualGasUsed), reason: r.result.reason }; break; }
        await sleep(1000);
      }
    }
  } finally { kill(bundler); kill(geth); kill(anvil); await sleep(1000); }
  return out;
}

const which = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(OPS);
const results: any[] = [];
for (const [i, k] of which.entries()) {
  const r = await replay(k, OPS[k]!, i);
  console.log(JSON.stringify(r, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  results.push(r);
}
writeFileSync(join(HERE, `replay-geth-results${STAKE_PM ? "-staked" : ""}.json`), JSON.stringify(results, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
process.exit(0);
