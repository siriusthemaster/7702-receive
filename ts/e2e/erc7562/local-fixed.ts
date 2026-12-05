// ERC-7562 check of the FIXED contracts with the eth-infinitism reference bundler (safe mode, geth native
// erc7562Tracer) on a local geth --dev chain (chainId 1337, Prague/Osaka) that carries the canonical
// EntryPoint v0.8 + SenderCreator bytecode copied from Sepolia. StealthSweepAccount, SweepPaymaster (signer
// mode) and TestUSD are deployed fresh from contracts/out, and three exits shaped like the Sepolia ops go
// through eth_sendUserOperation -> debug_bundler_sendBundleNow -> receipt:
//   A': token-only exit, paymaster (signer mode)   B': same, second one-time key   C': ETH-only, self-paid
// Phase 1 submits A' against an UNSTAKED paymaster, phase 2 stakes it (addStake 1 ETH, 1 day) and runs all.
// One-time keys are random here (the on-chain validation path does not depend on scheme 1 vs 3).
//
//   npx tsx e2e/erc7562/local-fixed.ts      (needs contracts/out built and logs/genesis-B.json from replay-geth.ts as chain-config template)
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync, statSync, mkdirSync, createWriteStream, rmSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient, createWalletClient, http, parseAbi, parseEther, slice, size, hexToBigInt, toHex, formatUnits,
  type Hex, type Address,
} from "viem";
import { privateKeyToAccount, generatePrivateKey, mnemonicToAccount } from "viem/accounts";
import { buildExit, SEPOLIA_GAS, ZERO, type ExitPlan } from "../../src/exit4337.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOLS = process.env.ERC7562_TOOLS ?? "/workspace/vit/erc7562-tools";
const REF_DIR = process.env.REF_BUNDLER_DIR ?? join(TOOLS, "ei-bundler");
const GETH = process.env.GETH_BIN ?? join(TOOLS, "bin/geth");
const OUT = new URL("../../../contracts/out/", import.meta.url);
const EP = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108" as Address;
const SENDER_CREATOR = "0x449ed7c3e6fee6a97311d4b55475df59c44add33";
const CHAIN_ID = 1337;
const MNEMONIC = readFileSync(join(REF_DIR, "packages/bundler/localconfig/mnemonic.txt"), "utf8").trim(); // public "test ... junk"
const dev = mnemonicToAccount(MNEMONIC); // 0xf39F..., local chain only
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function rpc(url: string, method: string, params: unknown[]) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await r.json()) as { result?: any; error?: { code: number; message: string; data?: unknown } };
}
async function waitRpc(url: string, method: string, proc: ChildProcess, tries = 240) {
  for (let i = 0; i < tries; i++) {
    if (proc.exitCode !== null) throw new Error(`process for ${url} exited with ${proc.exitCode}`);
    try { const r = await rpc(url, method, []); if (r.result !== undefined) return; } catch {}
    await sleep(500);
  }
  throw new Error(`no rpc at ${url}`);
}
const art = (base: string, name: string) => {
  for (const c of [`${base}/${name}.json`, `${base}/${name}.default.json`, `${base}/${name}.ir.json`]) {
    try { const j = JSON.parse(readFileSync(new URL(c, OUT), "utf8")); return { abi: j.abi, bytecode: j.bytecode.object as Hex }; } catch {}
  }
  throw new Error(`artifact ${base} ${name}`);
};
const hexn = (v: bigint | number) => toHex(v);
// every ERC-7562 violation the reference parser finds for one op (local diagnostic patch prints them)
function violationsIn(logPath: string, from: number) {
  const txt = readFileSync(logPath, "utf8").slice(from);
  const m = txt.match(/ERC7562_ALL_VIOLATIONS (\[.*\])/);
  if (!m) return undefined;
  return (JSON.parse(m[1]!) as any[]).map((v) => ({ rule: v.rule, entity: v.entity, description: v.description }));
}

const sl = (h: Hex, a: number, b?: number) => slice(h, a, b) as Hex;
function toRpc(plan: ExitPlan) {
  const op = plan.op;
  const u: any = {
    sender: op.sender, nonce: hexn(op.nonce), factory: "0x7702", callData: op.callData,
    verificationGasLimit: hexn(hexToBigInt(sl(op.accountGasLimits, 0, 16))), callGasLimit: hexn(hexToBigInt(sl(op.accountGasLimits, 16, 32))),
    preVerificationGas: hexn(op.preVerificationGas),
    maxPriorityFeePerGas: hexn(hexToBigInt(sl(op.gasFees, 0, 16))), maxFeePerGas: hexn(hexToBigInt(sl(op.gasFees, 16, 32))),
    signature: op.signature,
  };
  if (size(op.paymasterAndData) >= 52) {
    u.paymaster = sl(op.paymasterAndData, 0, 20);
    u.paymasterVerificationGasLimit = hexn(hexToBigInt(sl(op.paymasterAndData, 20, 36)));
    u.paymasterPostOpGasLimit = hexn(hexToBigInt(sl(op.paymasterAndData, 36, 52)));
    u.paymasterData = sl(op.paymasterAndData, 52);
  }
  const a = plan.authorization as any;
  if (a) u.eip7702Auth = { address: a.address, chainId: hexn(a.chainId), nonce: hexn(a.nonce), r: hexn(hexToBigInt(a.r)), s: hexn(hexToBigInt(a.s)), yParity: hexn(a.yParity) }; // geth wants r/s as quantities (no leading zeros)
  return u;
}

const logDir = join(HERE, "logs"); mkdirSync(logDir, { recursive: true });
const src = JSON.parse(readFileSync(join(logDir, "genesis-B.json"), "utf8")); // chain config template
const sepRpc = process.env.SEPOLIA_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const epCode = (await rpc(sepRpc, "eth_getCode", [EP, "latest"])).result as Hex;
const scCode = (await rpc(sepRpc, "eth_getCode", [SENDER_CREATOR, "latest"])).result as Hex;
if (!epCode || epCode === "0x" || !scCode || scCode === "0x") throw new Error("could not read EntryPoint/SenderCreator code from Sepolia");
// Prague system contracts (EIP-4788, 2935, 7002, 7251): geth refuses to build blocks without them
const SYSTEM = ["0x000F3df6D732807Ef1319fB7B8bB8522d0Beac02", "0x0000F90827F1C53a10cb7A02335B175320002935",
  "0x00000961Ef480Eb55e80D19ad83579A64c007002", "0x0000BBdDc7CE488642fb579F8B00f3a590007251"];
const sys: Record<string, any> = {};
for (const a of SYSTEM) sys[a.toLowerCase()] = { balance: "0x0", nonce: "0x1", code: (await rpc(sepRpc, "eth_getCode", [a, "latest"])).result };
const now = Math.floor(Date.now() / 1000);
const genesis = { ...src, timestamp: hexn(now), config: { ...src.config, chainId: CHAIN_ID }, baseFeePerGas: hexn(1_000_000_000n), gasLimit: hexn(60_000_000n),
  alloc: { ...sys, [EP.toLowerCase()]: { balance: "0x0", code: epCode }, [SENDER_CREATOR]: { balance: "0x0", code: scCode, nonce: "0x1" }, [dev.address.toLowerCase()]: { balance: hexn(parseEther("1000")) } } };
const dataDir = "/tmp/erc7562-geth-local";
if (existsSync(dataDir)) rmSync(dataDir, { recursive: true, force: true }); // own scratch dir
mkdirSync(dataDir, { recursive: true });
const gfile = join(logDir, "genesis-local.json");
writeFileSync(gfile, JSON.stringify(genesis, null, 1));
execFileSync(GETH, ["--datadir", dataDir, "init", gfile], { stdio: "ignore" });
const gethUrl = "http://127.0.0.1:8699", bUrl = "http://127.0.0.1:4399/rpc";
const geth = spawn(GETH, ["--dev", "--datadir", dataDir, "--http", "--http.port", "8699", "--http.api", "eth,net,web3,debug,txpool", "--port", "0", "--authrpc.port", "8799",
  "--nodiscover", "--maxpeers", "0", "--rpc.gascap", "0", "--verbosity", "3"], { stdio: ["ignore", "pipe", "pipe"] });
const gl = createWriteStream(join(logDir, "geth-local.log")); geth.stdout!.pipe(gl); geth.stderr!.pipe(gl);
let bundler: ChildProcess | undefined;
const result: any = { chainId: CHAIN_ID, phases: {} };
try {
  await waitRpc(gethUrl, "eth_chainId", geth);
  const chain = { id: CHAIN_ID, name: "local", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [gethUrl] } } } as const;
  const pub = createPublicClient({ chain, transport: http(gethUrl) });
  const w = createWalletClient({ chain, transport: http(gethUrl), account: dev });
  // geth --dev answers "transaction indexing is in progress" for a while after start: poll ourselves
  const wait = async (hash: Hex) => {
    for (let i = 0; i < 120; i++) {
      try { const r = await pub.getTransactionReceipt({ hash }); if (r) return r; } catch {}
      await sleep(500);
    }
    throw new Error(`no receipt for ${hash}`);
  };
  const deploy = async (base: string, name: string, args: unknown[]) => {
    const a = art(base, name);
    const h = await w.deployContract({ abi: a.abi, bytecode: a.bytecode, args } as never);
    const r = await wait(h);
    if (!r.contractAddress) throw new Error(`deploy ${name}`);
    return r.contractAddress as Address;
  };
  const erc20 = parseAbi(["function mint(address,uint256)", "function balanceOf(address) view returns (uint256)"]);
  const pmAbi = parseAbi(["function deposit() payable", "function addStake(uint32) payable", "function totals() view returns (uint96,uint96,uint32,uint32)"]);
  const token = await deploy("MockERC20Permit.sol", "MockERC20Permit", ["Test USD", "tUSD"]);
  const acct = await deploy("StealthSweepAccount.sol", "StealthSweepAccount", [EP]);
  const pmSigner = privateKeyToAccount(generatePrivateKey());
  const pm = await deploy("SweepPaymaster.sol", "SweepPaymaster", [EP, {
    module: ZERO, sweepSelector: "0x00000000", accountImpl: acct, feeToken: token, minFee: 100_000n, feePerEth: 3000n * 10n ** 6n,
    maxCostPerOp: parseEther("0.01"), maxTokens: 4n, maxStrikes: 3n, signer: pmSigner.address,
  }]);
  await wait(await w.writeContract({ address: pm, abi: pmAbi, functionName: "deposit", value: parseEther("1") }));
  result.deployed = { token, acct, pm };

  const cfg = join(logDir, "ref-local-config.json");
  writeFileSync(cfg, JSON.stringify({ chainId: CHAIN_ID, gasFactor: "1", port: "4399", privateApiPort: "4499", network: gethUrl, entryPoint: EP,
    beneficiary: dev.address, minBalance: "0", mnemonic: join(REF_DIR, "packages/bundler/localconfig/mnemonic.txt"), maxBundleGas: 30e6,
    minStake: "1", minUnstakeDelay: 0, autoBundleInterval: 0, autoBundleMempoolSize: 0, debugRpc: true }, null, 2));
  bundler = spawn("node", [join(REF_DIR, "packages/bundler/dist/src/exec.js"), "--config", cfg], { cwd: join(REF_DIR, "packages/bundler"),
    env: { ...process.env, DEBUG: process.env.DEBUG ?? "aa.*" }, stdio: ["ignore", "pipe", "pipe"] });
  const bLogPath = join(logDir, "ref-local.log");
  const bl = createWriteStream(bLogPath); bundler.stdout!.pipe(bl); bundler.stderr!.pipe(bl);
  await waitRpc(bUrl, "eth_supportedEntryPoints", bundler);

  const sign = async (h: Hex) => pmSigner.signMessage({ message: { raw: h } });
  const fees = { maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
  const mk = async (label: string, kind: "token" | "eth") => {
    const key = generatePrivateKey();
    const s = privateKeyToAccount(key).address;
    const dest = privateKeyToAccount(generatePrivateKey()).address;
    if (kind === "token") await wait(await w.writeContract({ address: token, abi: erc20, functionName: "mint", args: [s, 100_000_000n] }));
    else await wait(await w.sendTransaction({ to: s, value: parseEther("0.05") }));
    const plan = await buildExit({ client: pub as never, chainId: CHAIN_ID, entryPoint: EP, accountImpl: acct, oneTimeKey: key, to: dest,
      tokens: kind === "token" ? [token] : [], sweepEth: kind === "eth",
      paymaster: kind === "token" ? { address: pm, feeToken: token, validUntil: Math.floor(Date.now() / 1000) + 900, signer: sign } : undefined,
      gas: SEPOLIA_GAS, ...fees });
    return { label, kind, s, dest, plan };
  };
  const submit = async (x: Awaited<ReturnType<typeof mk>>) => {
    await sleep(300);
    const off = statSync(bLogPath).size;
    const sent = await rpc(bUrl, "eth_sendUserOperation", [toRpc(x.plan), EP]);
    const r: any = { sender: x.s, kind: x.kind };
    await sleep(500);
    r.violations = violationsIn(bLogPath, off);
    if (sent.error) { r.validation = "REJECTED"; r.error = sent.error; return r; }
    r.validation = "ACCEPTED"; r.userOpHash = sent.result;
    const b = await rpc(bUrl, "debug_bundler_sendBundleNow", []);
    r.bundle = b.error ? { error: b.error } : b.result;
    for (let i = 0; i < 20 && !r.receipt; i++) {
      const rc = await rpc(bUrl, "eth_getUserOperationReceipt", [sent.result]);
      if (rc.result) r.receipt = { success: rc.result.success, actualGasUsed: Number(rc.result.actualGasUsed), tx: rc.result.receipt?.transactionHash };
      else await sleep(500);
    }
    if (x.kind === "token") {
      r.destToken = formatUnits((await pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [x.dest] })) as bigint, 6);
      r.senderToken = formatUnits((await pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [x.s] })) as bigint, 6);
    } else {
      r.destEth = (await pub.getBalance({ address: x.dest })).toString();
    }
    return r;
  };

  // phase 1: unstaked paymaster
  const a1 = await mk("A'", "token");
  result.phases.unstakedPaymaster = { "A'": await submit(a1) };
  // phase 2: stake the paymaster, run A', B', C'
  await wait(await w.writeContract({ address: pm, abi: pmAbi, functionName: "addStake", args: [86400], value: parseEther("1") }));
  const staked: any = {};
  for (const [label, kind] of [["A'", "token"], ["B'", "token"], ["C'", "eth"]] as const) staked[label] = await submit(await mk(label, kind));
  result.phases.stakedPaymaster = staked;
  result.paymasterTotals = ((await pub.readContract({ address: pm, abi: pmAbi, functionName: "totals" })) as readonly bigint[]).map(String);
} finally {
  try { bundler?.kill("SIGTERM"); } catch {}
  try { geth.kill("SIGTERM"); } catch {}
  await sleep(1000);
}
console.log(JSON.stringify(result, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
writeFileSync(join(HERE, "local-fixed-results.json"), JSON.stringify(result, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
process.exit(0);
