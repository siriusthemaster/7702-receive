// Live run on Ethereum Sepolia (chain 11155111) ONLY. Test ETH only.
// Needs SEPOLIA_PRIVATE_KEY and SEPOLIA_RPC_URL in the environment (never printed).
// Extra keys (7702 wallet, Kernel owner, stealth keys) live in SECRETS_DIR (mode 600). Resumable: state.json.
//
//   set -a; . /home/box/.secrets/sepolia.env; set +a; CONFIRM_NETWORK=11155111 npx tsx e2e/sepolia.ts
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import assert from "node:assert/strict";
import {
  concat,
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  formatUnits,
  http,
  keccak256,
  parseAbi,
  parseAbiItem,
  parseEther,
  parseSignature,
  toEventSelector,
  toFunctionSelector,
  type Address,
  type Hex,
} from "viem";
import { sepolia } from "viem/chains";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { deriveStealthAddress, generateStealthKeys, type StealthKeys } from "../src/stealth.js";
import { buildUserOp, entryPointAbi, handleOpsData, sweepCallData, type PermitItem } from "../src/aa.js";
import {
  ANNOUNCER,
  REGISTRY,
  buildBatchSweep,
  delegateAbi,
  isDelegatedTo,
  moduleAbi,
  ppParams,
  scan,
  signItems,
  type Found,
} from "../src/receive.js";

const CHAIN_ID = 11155111;
const RPC = process.env.SEPOLIA_RPC_URL!;
const MAIN_KEY = process.env.SEPOLIA_PRIVATE_KEY as Hex;
if (!RPC || !MAIN_KEY) throw new Error("set SEPOLIA_RPC_URL and SEPOLIA_PRIVATE_KEY");
if (process.env.CONFIRM_NETWORK !== String(CHAIN_ID)) throw new Error("set CONFIRM_NETWORK=11155111");

const SECRETS_DIR = process.env.SECRETS_DIR ?? "/home/box/.secrets";
const KEYS_FILE = `${SECRETS_DIR}/sepolia-7702-keys.json`;
const STATE_FILE = new URL("./sepolia-state.json", import.meta.url);
const MAX_SPEND = parseEther("0.02"); // hard budget for the main address, in wei
const ENTRYPOINT_V08 = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108" as Address;
const PP_ENTRYPOINT = "0x34A2068192b1297f2a7f85D7D8CdE66F8F0921cB" as Address; // 0xbow Privacy Pools, Sepolia
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

const OUT = new URL("../../contracts/out/", import.meta.url);
const art = (file: string, name: string) => {
  // forge names the artifact per compiler profile when a file is built twice (default + via-ir)
  const base = file.split("/").pop()!;
  const cands = [`${file}/${name}.json`, `${base}/${name}.json`, `${base}/${name}.default.json`, `${base}/${name}.ir.json`];
  const hit = cands.find((c) => { try { readFileSync(new URL(c, OUT)); return true; } catch { return false; } });
  if (!hit) throw new Error(`artifact not found: ${file} ${name}`);
  const j = JSON.parse(readFileSync(new URL(hit, OUT), "utf8"));
  return { abi: j.abi, bytecode: j.bytecode.object as Hex };
};

// ---------- secrets + state ----------
type Keys = { w7702: Hex; kernelOwner: Hex; stealthA: StealthKeys; stealthC: StealthKeys };
function loadKeys(): Keys {
  if (existsSync(KEYS_FILE)) return JSON.parse(readFileSync(KEYS_FILE, "utf8"));
  const k: Keys = { w7702: generatePrivateKey(), kernelOwner: generatePrivateKey(), stealthA: generateStealthKeys(), stealthC: generateStealthKeys() };
  writeFileSync(KEYS_FILE, JSON.stringify(k), { mode: 0o600 });
  chmodSync(KEYS_FILE, 0o600);
  return k;
}
type Tx = { label: string; hash: Hex; gasUsed: string; block: string };
type State = { startBalance?: string; deployed: Record<string, Address>; txs: Tx[]; notes: Record<string, unknown> };
const state: State = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : { deployed: {}, txs: [], notes: {} };
const save = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
const log = (...a: unknown[]) => console.log(...a);

const keys = loadKeys();
const transport = http(RPC, { retryCount: 6, retryDelay: 800, timeout: 60_000 });
const pub = createPublicClient({ chain: sepolia, transport });
const mk = (key: Hex) => createWalletClient({ chain: sepolia, transport, account: privateKeyToAccount(key) });
const main = mk(MAIN_KEY);
const w = mk(keys.w7702);
const mainAddr = main.account.address;
const wAddr = w.account.address;

async function assertChain() {
  const id = await pub.getChainId();
  assert.equal(id, CHAIN_ID, `refusing to send: chainId ${id} != ${CHAIN_ID}`);
}
async function budgetCheck() {
  const bal = await pub.getBalance({ address: mainAddr });
  const start = BigInt(state.startBalance!);
  assert.ok(start - bal <= MAX_SPEND, `budget exceeded: spent ${formatEther(start - bal)} ETH`);
}
/** Public RPCs are load balanced: wait until several consecutive reads see the block, so follow-up reads are not stale. */
async function settle(block: bigint) {
  let ok = 0;
  for (let i = 0; i < 60 && ok < 4; i++) {
    const n = await pub.getBlockNumber({ cacheTime: 0 });
    if (n >= block) ok++;
    else {
      ok = 0;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}
/** Retry a read+assert block a few times: guards against a lagging RPC node. */
async function eventually<T>(fn: () => Promise<T>, tries = 15): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw last;
}
/** Every tx goes through here: chainId hard-asserted, budget checked, receipt recorded. */
async function send(label: string, fn: () => Promise<Hex>, opts: { allowRevert?: boolean } = {}) {
  await assertChain();
  await budgetCheck();
  const hash = await fn();
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 240_000 });
  await settle(r.blockNumber);
  state.txs.push({ label, hash, gasUsed: r.gasUsed.toString(), block: r.blockNumber.toString() });
  save();
  log(`${r.status === "success" ? "ok " : "FAIL"} ${label} | gas ${r.gasUsed} | https://sepolia.etherscan.io/tx/${hash}`);
  if (r.status !== "success" && !opts.allowRevert) throw new Error(`${label} reverted: ${hash}`);
  return r;
}
async function deployOnce(name: string, file: string, contract: string, args: unknown[] = []) {
  if (state.deployed[name]) return state.deployed[name]!;
  const a = art(file, contract);
  const r = await send(`deploy ${name}`, () => main.deployContract({ abi: a.abi, bytecode: a.bytecode, args }));
  state.deployed[name] = r.contractAddress as Address;
  save();
  log(`   ${name} = ${r.contractAddress}`);
  return state.deployed[name]!;
}
const done = (k: string) => !!state.notes[k];
const mark = (k: string, v: unknown = true) => {
  state.notes[k] = v;
  save();
};

const erc20 = parseAbi(["function mint(address,uint256)", "function balanceOf(address) view returns (uint256)"]);
const registryAbi = parseAbi(["function stealthMetaAddressOf(address,uint256) view returns (bytes)"]);
const announcerAbi = parseAbi(["function announce(uint256,address,bytes,bytes)"]);
const tag = (n: number) => ("0x" + n.toString(16).padStart(2, "0")) as Hex;

async function main_() {
  await assertChain();
  const [codeReg, codeAnn, codeEp, codePP] = await Promise.all([ENTRYPOINT_V08, REGISTRY, ANNOUNCER, PP_ENTRYPOINT].map((a) => pub.getCode({ address: a })));
  assert.ok(codeReg && codeAnn && codeEp && codePP, "canonical contracts missing on this chain");
  if (!state.startBalance) {
    state.startBalance = (await pub.getBalance({ address: mainAddr })).toString();
    save();
  }
  log(`chain ${CHAIN_ID} | main ${mainAddr} | 7702 wallet ${wAddr} | start balance ${formatEther(BigInt(state.startBalance))} ETH`);

  // ---------- 1. Deploy ----------
  const sweepImpl = await deployOnce("StealthSweep7702", "StealthSweep7702.sol", "StealthSweep7702");
  const delegateImpl = await deployOnce("PrivateReceive7702", "PrivateReceive7702.sol", "PrivateReceive7702", [sweepImpl, REGISTRY]);
  const module = await deployOnce("PrivateReceiveModule", "PrivateReceiveModule.sol", "PrivateReceiveModule", [sweepImpl, REGISTRY]);
  const usdc = await deployOnce("TestUSD (MockERC20Permit)", "MockERC20Permit.sol", "MockERC20Permit", ["Test USD", "tUSD"]);
  const batchSweepSel = toFunctionSelector(moduleAbi[0] as never);
  const pm = await deployOnce("SweepPaymaster", "SweepPaymaster.sol", "SweepPaymaster", [ENTRYPOINT_V08, module, batchSweepSel, usdc, 100_000n]);
  const uups = await deployOnce("KernelUUPS", "KernelUUPS.sol", "KernelUUPS", [ENTRYPOINT_V08]);
  const kEcdsa = await deployOnce("KernelImmutableECDSA", "KernelImmutableECDSA.sol", "KernelImmutableECDSA", [ENTRYPOINT_V08]);
  const factory = await deployOnce("KernelFactory", "KernelFactory.sol", "KernelFactory", [uups, kEcdsa]);
  const batcher = await deployOnce("StealthSinkBatcher", "StealthSinkBatcher.sol", "StealthSinkBatcher", [sweepImpl]);
  const ppSink = await deployOnce("PrivacyPoolsSink", "PrivacyPoolsSink.sol", "PrivacyPoolsSink", [PP_ENTRYPOINT]);

  if (!done("paymasterDeposit")) {
    const pmAbi = parseAbi(["function deposit() payable"]);
    await send("paymaster EntryPoint deposit 0.0015 ETH", () => main.writeContract({ address: pm, abi: pmAbi, functionName: "deposit", value: parseEther("0.0015") }));
    mark("paymasterDeposit");
  }
  if (!done("fundW")) {
    await send("fund 7702 wallet 0.002 ETH", () => main.sendTransaction({ to: wAddr, value: parseEther("0.002") }));
    mark("fundW");
  }
  const bal = (a: Address) => pub.readContract({ address: usdc, abi: erc20, functionName: "balanceOf", args: [a] }) as Promise<bigint>;

  const pay = async (label: string, meta: Hex, tokenAmt: bigint, ethAmt: bigint, mintToken = true) => {
    const p = deriveStealthAddress(meta);
    if (tokenAmt > 0n && mintToken)
      await send(`${label}: mint ${formatUnits(tokenAmt, 6)} tUSD to one-time address`, () => main.writeContract({ address: usdc, abi: erc20, functionName: "mint", args: [p.stealthAddress, tokenAmt] }));
    if (ethAmt > 0n)
      await send(`${label}: send ${formatEther(ethAmt)} ETH to one-time address`, () => main.sendTransaction({ to: p.stealthAddress, value: ethAmt }));
    await send(`${label}: ERC-5564 announce`, () =>
      main.writeContract({ address: ANNOUNCER, abi: announcerAbi, functionName: "announce", args: [1n, p.stealthAddress, p.ephemeralPublicKey, tag(p.viewTag)] }),
    );
    return p.stealthAddress as Address;
  };
  const fresh = async (found: Found[], pre: Set<string>) => found.filter((f) => !pre.has(f.stealthAddress.toLowerCase()));

  // ---------- 2. 7702 delegation of the wallet + meta-address registration ----------
  if (!(await isDelegatedTo(pub, wAddr, delegateImpl))) {
    await assertChain();
    const auth = await w.signAuthorization({ contractAddress: delegateImpl, executor: "self" });
    await send("7702: wallet self-delegates to PrivateReceive7702 + setup(meta) -> ERC-6538", () =>
      w.writeContract({ address: wAddr, abi: delegateAbi, functionName: "setup", args: [keys.stealthA.metaAddress, 100, ZERO], authorizationList: [auth] }),
    );
  }
  assert.ok(await isDelegatedTo(pub, wAddr, delegateImpl), "wallet not delegated");
  const regMeta = await eventually(async () => {
    const m = await pub.readContract({ address: REGISTRY, abi: registryAbi, functionName: "stealthMetaAddressOf", args: [wAddr, 1n] });
    assert.equal(m.toLowerCase(), keys.stealthA.metaAddress.toLowerCase());
    return m;
  });
  log(`7702 wallet ${wAddr}: code = 0xef0100||${delegateImpl}, meta-address registered in the real ERC-6538 registry`);

  // ---------- 3+4a. Receive 2 stealth payments, sweep into the 7702 wallet via a sponsor tx (type-4, 2 authorizations) ----------
  if (!done("sweepA")) {
    const from = await pub.getBlockNumber({ cacheTime: 0 });
    await pay("A1", regMeta, 100n * 10n ** 6n, parseEther("0.0005"));
    await pay("A2", regMeta, 40n * 10n ** 6n, parseEther("0.0005"));
    const found = await eventually(async () => {
      const f = await scan(pub, keys.stealthA, { fromBlock: from });
      assert.equal(f.length, 2, "scan must find exactly the 2 payments");
      return f;
    });
    log(`scan with the view key found ${found.length} payments`);
    const plan = await buildBatchSweep({
      client: pub, chainId: CHAIN_ID, sweepImpl, target: { kind: "7702", account: wAddr }, found, tokens: [usdc], eth: true,
      fee: { token: usdc, amount: 10_000n }, // 0.01 tUSD to the sponsor (cap is 1%)
    });
    const w0 = await bal(wAddr), e0 = await pub.getBalance({ address: wAddr });
    const r = await send("A sweep: sponsor batchSweep of 2 one-time addresses into the 7702 wallet", () =>
      main.sendTransaction({ to: plan.to, data: plan.data, authorizationList: plan.authorizationList, gas: 900_000n }),
    );
    await eventually(async () => {
      assert.equal((await bal(wAddr)) - w0, 140n * 10n ** 6n - 10_000n);
      assert.equal((await pub.getBalance({ address: wAddr })) - e0, parseEther("0.001"));
      for (const f of found) {
        assert.equal(await bal(f.stealthAddress), 0n);
        assert.equal(await pub.getBalance({ address: f.stealthAddress }), 0n);
      }
    });
    mark("sweepA", { gas: r.gasUsed.toString() });
    log(`A  wallet received 139.99 tUSD + 0.001 ETH, one-time addresses are empty`);
  }

  // ---------- 4b. Kernel v4 + EntryPoint v0.8 + SweepPaymaster ----------
  const factoryAbi = parseAbi([
    "struct Install { uint256 moduleType; address module; bytes moduleData; bytes internalData; }",
    "function deployECDSA(address signer, Install[] initialPackages, uint256 nonce) payable returns (address)",
    "function getECDSAAddress(address signer, Install[] initialPackages, uint256 nonce) view returns (address)",
  ]);
  const ownerC = privateKeyToAccount(keys.kernelOwner).address;
  const pkgs = [{
    moduleType: 2n, module,
    moduleData: encodeAbiParameters([{ type: "bytes" }, { type: "uint16" }, { type: "address" }], [keys.stealthC.metaAddress, 100, ZERO]),
    internalData: "0x" as Hex,
  }];
  const kernelAcct = (await pub.readContract({ address: factory, abi: factoryAbi, functionName: "getECDSAAddress", args: [ownerC, pkgs, 0n] })) as Address;
  log(`Kernel v4 account (counterfactual) ${kernelAcct}, owner ${ownerC}`);

  if (!done("handleOps")) {
    if (!done("cPaid")) {
      const from = await pub.getBlockNumber({ cacheTime: 0 });
      await pay("C1", keys.stealthC.metaAddress, 70n * 10n ** 6n, 0n);
      await pay("C2", keys.stealthC.metaAddress, 20n * 10n ** 6n, 0n);
      // permit-only payment: tokens + announcement, no delegation needed
      const permitPay = deriveStealthAddress(keys.stealthC.metaAddress);
      await send("C3 (permit item): mint 50 tUSD to one-time address", () => main.writeContract({ address: usdc, abi: erc20, functionName: "mint", args: [permitPay.stealthAddress, 50n * 10n ** 6n] }));
      await send("C3 (permit item): ERC-5564 announce", () =>
        main.writeContract({ address: ANNOUNCER, abi: announcerAbi, functionName: "announce", args: [1n, permitPay.stealthAddress, permitPay.ephemeralPublicKey, tag(permitPay.viewTag)] }),
      );
      mark("cPaid", from.toString());
    }
    const from = BigInt(state.notes.cPaid as string);
    const foundC = await eventually(async () => {
      const f = await scan(pub, keys.stealthC, { fromBlock: from });
      assert.equal(f.length, 3);
      return f;
    });
    // the permit item is the one-time address holding 50 tUSD (the 7702 items hold 70 and 20)
    let permitFound: Found | undefined;
    for (const f of foundC) if ((await bal(f.stealthAddress)) === 50n * 10n ** 6n) permitFound = f;
    assert.ok(permitFound, "permit item not found");
    const sweepFound = foundC.filter((f) => f !== permitFound);
    const { items, authorizationList } = await signItems({
      client: pub, chainId: CHAIN_ID, sweepImpl, found: sweepFound, destinations: sweepFound.map(() => kernelAcct), tokens: [usdc], eth: false,
    });
    const latest = await pub.getBlock();
    const deadline = latest.timestamp + 3600n;
    const permitSig = await privateKeyToAccount(permitFound.stealthKey).signTypedData({
      domain: { name: "Test USD", version: "1", chainId: CHAIN_ID, verifyingContract: usdc },
      types: { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
      primaryType: "Permit",
      message: { owner: permitFound.stealthAddress, spender: module, value: 50n * 10n ** 6n, nonce: 0n, deadline },
    });
    const ps = parseSignature(permitSig);
    const permitItem: PermitItem = { stealth: permitFound.stealthAddress, token: usdc, value: 50n * 10n ** 6n, deadline, v: Number(ps.v ?? BigInt(27 + (ps.yParity ?? 0))), r: ps.r, s: ps.s };

    const pmFee = 500_000n; // 0.5 tUSD back to the paymaster inside the same UserOp
    const initCode = concat([factory, encodeFunctionData({ abi: factoryAbi, functionName: "deployECDSA", args: [ownerC, pkgs, 0n] })]);
    const callData = sweepCallData({ account: kernelAcct, module, items, permits: [permitItem], paymaster: pm, feeToken: usdc, paymasterFee: pmFee });
    const base = latest.baseFeePerGas ?? 1_000_000_000n;
    const op = await buildUserOp({
      client: pub, entryPoint: ENTRYPOINT_V08, sender: kernelAcct, ownerKey: keys.kernelOwner, callData, initCode, paymaster: pm,
      maxFeePerGas: base * 3n + 1000n, maxPriorityFeePerGas: 1000n,
      // Sepolia currently prices account creation and state writes well above the local anvil run, so more headroom than e2e.ts
      gas: { verification: 3_000_000n, call: 1_500_000n, preVerification: 100_000n, pmVerification: 200_000n, pmPostOp: 50_000n },
    });
    const dep0 = (await pub.readContract({ address: ENTRYPOINT_V08, abi: entryPointAbi, functionName: "balanceOf", args: [pm] })) as bigint;
    const k0 = await bal(kernelAcct), pm0 = await bal(pm);
    const r = await send("C handleOps (EntryPoint v0.8): deploy Kernel + sweep 2 via 7702 + 1 permit + pay paymaster in-band", () =>
      main.sendTransaction({ to: ENTRYPOINT_V08, data: handleOpsData([op], mainAddr), ...(authorizationList.length ? { authorizationList } : {}), gas: 7_000_000n }),
    );
    const opEvent = parseAbiItem("event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)");
    const evs = r.logs.flatMap((l) => { try { return [decodeEventLog({ abi: [opEvent], data: l.data, topics: l.topics })]; } catch { return []; } });
    assert.equal(evs.length, 1);
    const a = evs[0]!.args as { success: boolean; actualGasCost: bigint; actualGasUsed: bigint };
    assert.equal(a.success, true, "UserOperation reported failure");
    const dep1 = await eventually(async () => {
      assert.ok(((await pub.getCode({ address: kernelAcct })) ?? "0x").length > 2, "kernel not deployed");
      assert.equal((await bal(kernelAcct)) - k0, 140n * 10n ** 6n - pmFee);
      assert.equal(await pub.getBalance({ address: kernelAcct }), 0n);
      assert.equal((await bal(pm)) - pm0, pmFee);
      return (await pub.readContract({ address: ENTRYPOINT_V08, abi: entryPointAbi, functionName: "balanceOf", args: [pm] })) as bigint;
    });
    mark("handleOps", { gas: r.gasUsed.toString(), userOpGasUsed: a.actualGasUsed.toString(), paymasterDepositDelta: (dep0 - dep1).toString() });
    log(`C  Kernel account holds ${formatUnits(await bal(kernelAcct), 6)} tUSD and 0 ETH; paymaster got 0.5 tUSD; deposit -${dep0 - dep1} wei; userOp actualGasUsed ${a.actualGasUsed}`);
  }
  if (!done("syncRegistry")) {
    const syncAbi = parseAbi(["function syncRegistry(address)"]);
    await send("C syncRegistry(kernel) -> ERC-6538", () => main.writeContract({ address: module, abi: syncAbi, functionName: "syncRegistry", args: [kernelAcct] }));
    await eventually(async () => {
      const regC = await pub.readContract({ address: REGISTRY, abi: registryAbi, functionName: "stealthMetaAddressOf", args: [kernelAcct, 1n] });
      assert.equal(regC.toLowerCase(), keys.stealthC.metaAddress.toLowerCase());
    });
    mark("syncRegistry");
  }

  // ---------- 5. PrivacyPoolsSink: ETH payment swept into the real Sepolia Privacy Pools ETH pool ----------
  if (!done("ppSink")) {
    const entryAbi = parseAbi(["function assetConfig(address) view returns (address pool,uint256 minimumDepositAmount,uint256 vettingFeeBPS,uint256 maxRelayFeeBPS)"]);
    const cfg = (await pub.readContract({ address: PP_ENTRYPOINT, abi: entryAbi, functionName: "assetConfig", args: [NATIVE] })) as readonly [Address, bigint, bigint, bigint];
    const [ethPool, minDep, vetBps] = cfg;
    log(`PP: ETH pool ${ethPool}, min deposit ${formatEther(minDep)} ETH, vetting fee ${vetBps} bps`);
    if (ethPool === ZERO) {
      log("PP: no ETH pool registered on Sepolia, skipping");
      mark("ppSink", { skipped: "no pool" });
    } else {
      const { poseidon2, poseidon3 } = await import("poseidon-lite");
      const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
      const rnd = () => BigInt(generatePrivateKey()) % FIELD;
      const amount = minDep + parseEther("0.0002");
      const from = await pub.getBlockNumber({ cacheTime: 0 });
      await pay("E1", regMeta, 0n, amount);
      const found = await eventually(async () => {
        const f = await scan(pub, keys.stealthA, { fromBlock: from });
        assert.equal(f.length, 1);
        return f;
      });
      const nullifier = rnd(), secret = rnd();
      const pre = poseidon2([nullifier, secret]);
      const recovery = privateKeyToAccount(found[0]!.stealthKey).address;
      writeFileSync(`${SECRETS_DIR}/sepolia-7702-ppnote.json`, JSON.stringify({ nullifier: nullifier.toString(), secret: secret.toString(), pre: pre.toString(), recovery, pool: ethPool }), { mode: 0o600 });
      const plan = await buildBatchSweep({
        client: pub, chainId: CHAIN_ID, sweepImpl, found, tokens: [], eth: true,
        target: { kind: "sink", batcher, sink: ppSink, params: [ppParams(pre, recovery)], settleTokens: [ZERO] },
      });
      const r = await send("E sweepToSink: one-time address -> PrivacyPoolsSink clone -> Privacy Pools ETH pool deposit", () =>
        main.sendTransaction({ to: plan.to, data: plan.data, authorizationList: plan.authorizationList, gas: 1_500_000n }),
      );
      const depEvt = parseAbiItem("event Deposited(address indexed _depositor, uint256 _commitment, uint256 _label, uint256 _value, uint256 _precommitmentHash)");
      const deps = r.logs.filter((l) => l.address.toLowerCase() === ethPool.toLowerCase() && l.topics[0] === toEventSelector(depEvt))
        .map((l) => decodeEventLog({ abi: [depEvt], data: l.data, topics: l.topics }).args as unknown as { _depositor: Address; _commitment: bigint; _label: bigint; _value: bigint; _precommitmentHash: bigint });
      assert.equal(deps.length, 1, "no Deposited event: deposit did not settle (funds stay in the clone, refundable by recovery)");
      const d = deps[0]!;
      assert.equal(d._precommitmentHash, pre);
      assert.equal(d._commitment, poseidon3([d._value, d._label, pre]));
      assert.equal(d._value, amount - (amount * vetBps) / 10_000n);
      mark("ppSink", { pool: ethPool, deposited: d._value.toString(), depositor: d._depositor, commitment: d._commitment.toString(), gas: r.gasUsed.toString() });
      log(`E  deposited ${formatEther(d._value)} ETH into the real pool; commitment recomputed from (nullifier, secret) matches; depositor = per-payment clone ${d._depositor}`);
    }
  }

  // ---------- summary ----------
  const mainBal = await pub.getBalance({ address: mainAddr });
  const wBal = await pub.getBalance({ address: wAddr });
  state.notes.final = {
    mainBalance: formatEther(mainBal), wBalance: formatEther(wBal),
    spentByMain: formatEther(BigInt(state.startBalance!) - mainBal),
    kernelAccount: kernelAcct, wallet7702: wAddr,
  };
  save();
  log("SEPOLIA RUN OK", JSON.stringify(state.notes.final));
}

main_().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
