// Gasless private receive, end to end: ERC-8441 scheme 3 (and ERC-5564 scheme 1) payment -> scan -> one-time
// key -> EIP-7702 authorization to StealthSweepAccount -> ERC-4337 v0.8 UserOperation (sender = the stealth
// address itself) -> SweepPaymaster sponsors gas and pulls its fee in postOp -> funds land at a fresh address
// or in Privacy Pools. Nobody sends ETH to the stealth address.
//
//   NETWORK=anvil   npx tsx e2e/exit4337.ts      spawns anvil --hardfork prague, throwaway keys
//   NETWORK=sepolia CONFIRM_NETWORK=11155111 SEPOLIA_RPC_URL=... npx tsx e2e/exit4337.ts
//                                              demo keys from e2e/.demo-keys.json (git-ignored), resumable
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import {
  concat,
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  formatEther,
  formatUnits,
  http,
  parseAbi,
  parseAbiItem,
  parseEther,
  toEventSelector,
  toFunctionSelector,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { foundry, sepolia } from "viem/chains";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { poseidon2, poseidon3 } from "poseidon-lite";
import { generateStealthKeys } from "../src/stealth.js";
import { checkValidation, touchedAddresses, type StructLog } from "../src/erc7562.js";
import { entryPointAbi } from "../src/aa.js";
import { ANNOUNCER, announcementEvent, moduleAbi, ppParams, sinkAbi } from "../src/receive.js";
import {
  ENTRYPOINT_V08,
  ZERO,
  buildExit,
  bundle,
  oneTimeKeys,
  SEPOLIA_GAS,
  paymasterAbi,
  payTo,
  scheme3Keys,
  userOpHash08,
  userOperationEvent,
  type ExitPlan,
} from "../src/exit4337.js";
import * as s3 from "../../../../t876/erc8441-ts/src/index.ts";

const NET = process.env.NETWORK ?? "anvil";
const SEP = NET === "sepolia";
if (SEP && process.env.CONFIRM_NETWORK !== "11155111") throw new Error("set CONFIRM_NETWORK=11155111");
const PP_ENTRYPOINT = "0x34A2068192b1297f2a7f85D7D8CdE66F8F0921cB" as Address; // 0xbow Privacy Pools, Sepolia
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as Address;
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const MAX_SPEND = parseEther("0.012"); // hard budget for the Sepolia demo deployer

const OUT = new URL("../../contracts/out/", import.meta.url);
const art = (file: string, name: string) => {
  // forge names the artifact per compiler profile when a file is built twice (default + via-ir)
  const base = file.split("/").pop()!;
  const cands = [`${file}/${name}.json`, `${base}/${name}.json`, `${base}/${name}.default.json`, `${base}/${name}.ir.json`];
  const hit = cands.find((c) => { try { readFileSync(new URL(c, OUT)); return true; } catch { return false; } });
  if (!hit) throw new Error(`artifact not found: ${file} ${name}`);
  const j = JSON.parse(readFileSync(new URL(hit, OUT), "utf8"));
  return { abi: j.abi, bytecode: j.bytecode.object as Hex, deployed: j.deployedBytecode.object as Hex };
};
const log = (...a: unknown[]) => console.log(...a);
const erc20 = parseAbi([
  "function mint(address,uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
]);
const announcerAbi = parseAbi(["function announce(uint256 schemeId, address stealthAddress, bytes ephemeralPubKey, bytes metadata)"]);

// ------------------------------------------------------------------ network + keys

const DEMO_FILE = new URL("./.demo-keys.json", import.meta.url);
const STATE_FILE = new URL(`./exit4337-${NET}-state.json`, import.meta.url);
const SECRET_STATE = new URL(`./.demo-${NET}-notes.json`, import.meta.url); // git-ignored: PP note secrets
type State = { deployed: Record<string, Address>; txs: { label: string; hash: Hex; gasUsed: string }[]; done: Record<string, unknown>; startBalance?: string };
const state: State = SEP && existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : { deployed: {}, txs: [], done: {} };
const save = () => SEP && writeFileSync(STATE_FILE, JSON.stringify(state, null, 1) + "\n");

let anvil: ChildProcess | undefined;
let RPC: string;
let chain: typeof sepolia | typeof foundry;
let keys: { deployer: Hex; pmSigner: Hex; scheme3Master: Hex };
if (SEP) {
  RPC = process.env.SEPOLIA_RPC_URL!;
  if (!RPC) throw new Error("set SEPOLIA_RPC_URL");
  chain = sepolia;
  keys = JSON.parse(readFileSync(DEMO_FILE, "utf8"));
} else {
  const port = 8900 + Math.floor(Math.random() * 300);
  RPC = `http://127.0.0.1:${port}`;
  chain = { ...foundry, rpcUrls: { default: { http: [RPC] } } } as unknown as typeof foundry;
  anvil = spawn(process.env.ANVIL ?? "anvil", ["--hardfork", "prague", "--port", String(port), "--silent", "--steps-tracing"], { stdio: "ignore" });
  // anvil's public dev account 0 (deployer, payer, bundler on this throwaway chain) + fresh randoms
  keys = { deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", pmSigner: generatePrivateKey(), scheme3Master: generatePrivateKey() };
}
const transport = http(RPC, { retryCount: 6, retryDelay: 800, timeout: 60_000 });
const pub = createPublicClient({ chain, transport }) as PublicClient;
const dep = createWalletClient({ chain, transport, account: privateKeyToAccount(keys.deployer) });
const depAddr = dep.account.address;
const pmSigner = privateKeyToAccount(keys.pmSigner);

async function settle(block: bigint) {
  if (!SEP) return;
  let ok = 0;
  for (let i = 0; i < 60 && ok < 3; i++) {
    const n = await pub.getBlockNumber({ cacheTime: 0 });
    if (n >= block) ok++;
    else {
      ok = 0;
      await sleep(1000);
    }
  }
}
async function eventually<T>(fn: () => Promise<T>, tries = SEP ? 15 : 1): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await sleep(2000);
    }
  }
  throw last;
}
const link = (h: Hex) => (SEP ? `https://sepolia.etherscan.io/tx/${h}` : h);
async function send(label: string, fn: () => Promise<Hex>): Promise<TransactionReceipt> {
  assert.equal(await pub.getChainId(), chain.id, "wrong chain");
  if (SEP) {
    const bal = await pub.getBalance({ address: depAddr });
    assert.ok(BigInt(state.startBalance!) - bal <= MAX_SPEND, "Sepolia budget exceeded");
  }
  const hash = await fn();
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 240_000 });
  await settle(r.blockNumber);
  state.txs.push({ label, hash, gasUsed: r.gasUsed.toString() });
  save();
  log(`${r.status === "success" ? "ok " : "FAIL"} ${label} | gas ${r.gasUsed} | ${link(hash)}`);
  if (r.status !== "success") throw new Error(`${label} reverted`);
  return r;
}
async function deployOnce(name: string, file: string, contract: string, args: unknown[] = []): Promise<Address> {
  if (state.deployed[name]) return state.deployed[name]!;
  const a = art(file, contract);
  const r = await send(`deploy ${name}`, () => dep.deployContract({ abi: a.abi, bytecode: a.bytecode, args } as never));
  state.deployed[name] = r.contractAddress!;
  save();
  return r.contractAddress!;
}
const bal = (token: Address, a: Address) => pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [a] }) as Promise<bigint>;

async function fees() {
  const b = await pub.getBlock({ blockTag: "latest" });
  const base = b.baseFeePerGas ?? 1_000_000_000n;
  const prio = SEP ? 1_000_000n : 1_000_000_000n;
  return { maxFeePerGas: base * 3n + prio, maxPriorityFeePerGas: prio };
}

function opResult(r: TransactionReceipt, ep: Address) {
  const evs = r.logs
    .filter((l) => l.address.toLowerCase() === ep.toLowerCase() && l.topics[0] === toEventSelector(userOperationEvent))
    .map((l) => decodeEventLog({ abi: [userOperationEvent], data: l.data, topics: l.topics }).args);
  assert.equal(evs.length, 1);
  return evs[0]!;
}

// ------------------------------------------------------------------ main

async function main() {
  if (!SEP) {
    for (let i = 0; i < 60; i++) {
      try {
        await pub.getChainId();
        break;
      } catch {
        await sleep(100);
      }
    }
  }
  const chainId = await pub.getChainId();
  if (SEP) {
    const b = await pub.getBalance({ address: depAddr });
    log(`demo deployer ${depAddr}: ${formatEther(b)} ETH`);
    if (b < parseEther("0.004") && !state.startBalance) {
      log(`NEEDS FUNDING: send about 0.01 Sepolia ETH to ${depAddr}, then re-run`);
      process.exitCode = 2;
      return;
    }
    state.startBalance ??= b.toString();
    save();
  }

  // ---------- deploy ----------
  let ep: Address;
  let token: Address;
  if (SEP) {
    ep = ENTRYPOINT_V08;
    token = "0x8091feebc7bde64d7328ec2df3271401cb9ea9ae"; // TestUSD (MockERC20Permit) from the first Sepolia run
  } else {
    ep = await deployOnce("EntryPoint", "EntryPoint.sol", "EntryPoint");
    token = await deployOnce("TestUSD", "MockERC20Permit.sol", "MockERC20Permit", ["Test USD", "tUSD"]);
    const ann = art("ERC5564Announcer.sol", "ERC5564Announcer");
    await pub.request({ method: "anvil_setCode" as never, params: [ANNOUNCER, ann.deployed] as never });
  }
  const acct = await deployOnce("StealthSweepAccount", "StealthSweepAccount.sol", "StealthSweepAccount", [ep]);
  const module = SEP ? ("0xda848cc6524fdbfacdc94ef368915b735b742717" as Address) : ZERO; // K mode: PrivateReceiveModule
  const cfg = (signer: Address) => ({
    module,
    sweepSelector: module === ZERO ? "0x00000000" : toFunctionSelector(moduleAbi[0] as never),
    accountImpl: acct,
    feeToken: token,
    minFee: 100_000n, // 0.1 tUSD
    feePerEth: 3000n * 10n ** 6n, // 3000 tUSD per ETH of maxCost
    maxCostPerOp: parseEther("0.01"),
    maxTokens: 4n,
    maxStrikes: 3n,
    signer,
  });
  const pmSigned = await deployOnce("SweepPaymaster (signer mode)", "SweepPaymaster.sol", "SweepPaymaster", [ep, cfg(pmSigner.address)]);
  const pmOpen = SEP ? undefined : await deployOnce("SweepPaymaster (permissionless)", "SweepPaymaster.sol", "SweepPaymaster", [ep, cfg(ZERO)]);
  for (const [name, pm, amt] of [["signer", pmSigned, SEP ? "0.002" : "1"], ...(pmOpen ? [["open", pmOpen, "1"]] : [])] as [string, Address, string][]) {
    if (!state.done[`deposit-${name}`]) {
      await send(`paymaster (${name}) EntryPoint deposit ${amt} ETH`, () => dep.writeContract({ address: pm, abi: paymasterAbi, functionName: "deposit", value: parseEther(amt) }));
      state.done[`deposit-${name}`] = true;
      save();
    }
  }
  log(`EntryPoint v0.8 ${ep} | StealthSweepAccount ${acct} | SweepPaymaster signer-mode ${pmSigned}${pmOpen ? ` | permissionless ${pmOpen}` : ""}`);

  // ---------- recipient keys ----------
  const r3 = scheme3Keys(Uint8Array.from(Buffer.from(keys.scheme3Master.slice(2), "hex")));
  const r1 = SEP && existsSync(SECRET_STATE) ? JSON.parse(readFileSync(SECRET_STATE, "utf8")).scheme1 : generateStealthKeys();
  const secrets: Record<string, unknown> = SEP && existsSync(SECRET_STATE) ? JSON.parse(readFileSync(SECRET_STATE, "utf8")) : {};
  secrets.scheme1 = r1;
  const saveSecrets = () => SEP && writeFileSync(SECRET_STATE, JSON.stringify(secrets, (_, v) => (typeof v === "bigint" ? v.toString() : v), 1), { mode: 0o600 });
  saveSecrets();
  log(`recipient: ERC-8441 scheme 3 meta-address ${r3.metaAddress.length} bytes (ML-KEM-768 + secp256k1), scheme 1 meta-address 66 bytes`);

  // ---------- payments (payer = deployer here; in reality any third party) ----------
  async function pay(tag: string, scheme: 1 | 3, amountToken: bigint, amountEth: bigint) {
    if (state.done[`pay-${tag}`]) return state.done[`pay-${tag}`] as { stealth: Address; block: string };
    const p = scheme === 3 ? payTo({ schemeId: 3, metaAddress: r3.metaAddress }) : payTo({ schemeId: 1, metaAddress: r1.metaAddress });
    if (amountToken) await send(`${tag}: mint ${formatUnits(amountToken, 6)} tUSD to one-time address`, () => dep.writeContract({ address: token, abi: erc20, functionName: "mint", args: [p.stealthAddress, amountToken] }));
    if (amountEth) await send(`${tag}: send ${formatEther(amountEth)} ETH to one-time address`, () => dep.sendTransaction({ to: p.stealthAddress, value: amountEth }));
    const md = amountToken ? s3.erc20TransferMetadata(p.viewTag, token, amountToken) : s3.nativeTransferMetadata(p.viewTag, amountEth);
    const r = await send(`${tag}: ERC-5564 announce, schemeId ${scheme}`, () =>
      dep.writeContract({ address: ANNOUNCER, abi: announcerAbi, functionName: "announce", args: [p.schemeId, p.stealthAddress, p.ephemeralPubKey as Hex, toHex(md)] }),
    );
    const out = { stealth: p.stealthAddress, block: r.blockNumber.toString() };
    state.done[`pay-${tag}`] = out;
    save();
    return out;
  }
  const payA = await pay("A (scheme 3, token)", 3, 100n * 10n ** 6n, 0n);
  const payB = await pay("B (scheme 1, token)", 1, 40n * 10n ** 6n, 0n);
  let ppCfg: readonly [Address, bigint, bigint, bigint] | undefined;
  if (SEP) {
    const entryAbi = parseAbi(["function assetConfig(address) view returns (address pool,uint256 minimumDepositAmount,uint256 vettingFeeBPS,uint256 maxRelayFeeBPS)"]);
    ppCfg = (await pub.readContract({ address: PP_ENTRYPOINT, abi: entryAbi, functionName: "assetConfig", args: [NATIVE] })) as readonly [Address, bigint, bigint, bigint];
  }
  const ethAmount = SEP ? ppCfg![1] + parseEther("0.0003") : parseEther("0.05");
  const payC = await pay("C (scheme 3, ETH)", 3, 0n, ethAmount);

  // ---------- scan: detection with the tracking key only, spending key derived per match ----------
  const fromBlock = BigInt(Math.min(Number(payA.block), Number(payB.block), Number(payC.block)));
  const found = await eventually(async () => {
    const logs = await pub.getLogs({ address: ANNOUNCER, event: announcementEvent, fromBlock, toBlock: "latest" });
    const f = oneTimeKeys(logs.map((l) => ({ topics: l.topics as Hex[], data: l.data, blockNumber: l.blockNumber })), { scheme1: r1, scheme3: r3 });
    for (const s of [payA.stealth, payB.stealth, payC.stealth]) assert.ok(f.some((x) => x.stealthAddress.toLowerCase() === s.toLowerCase()), `not found ${s}`);
    return f;
  });
  const key = (a: Address) => found.find((x) => x.stealthAddress.toLowerCase() === a.toLowerCase())!;
  log(`scan: ${found.length} payments matched (scheme ${found.map((f) => f.schemeId).join(", ")}); every one-time key re-derived and checked against its address`);
  for (const s of [payA.stealth, payB.stealth, payC.stealth]) assert.equal(await pub.getBalance({ address: s }), s === payC.stealth ? ethAmount : 0n);

  const sign = async (h: Hex) => pmSigner.signMessage({ message: { raw: h } });
  const summary: Record<string, unknown> = {};

  // ---------- exit helper ----------
  async function runExit(tag: string, plan: ExitPlan, opts: { pm?: Address; erc7562?: boolean }) {
    if (state.done[`exit-${tag}`]) return state.done[`exit-${tag}`];
    const b = bundle([plan], depAddr);
    const nAuth = b.authorizationList.length;
    const r = await send(`${tag}: handleOps (${nAuth ? `type-4, ${nAuth} authorization${nAuth === 1 ? "" : "s"}` : "already delegated"})`, () =>
      dep.sendTransaction({ to: ep, data: b.data, ...(nAuth ? { authorizationList: b.authorizationList } : {}), gas: SEP ? 3_500_000n : 2_500_000n }));
    const ev = opResult(r, ep);
    assert.equal(ev.success, true, `${tag}: op reverted`);
    assert.equal(ev.userOpHash, plan.userOpHash, "local v0.8 userOpHash = EntryPoint's");
    const onchainHash = await pub.readContract({ address: ep, abi: entryPointAbi, functionName: "getUserOpHash", args: [plan.op] });
    assert.equal(onchainHash, plan.userOpHash, "getUserOpHash after delegation = local hash");
    const code = await pub.getCode({ address: plan.op.sender });
    assert.equal(code?.toLowerCase(), concat(["0xef0100", acct]).toLowerCase(), "sender delegated to StealthSweepAccount");
    const out = { tx: r.transactionHash, txGas: r.gasUsed.toString(), opGas: ev.actualGasUsed.toString(), actualGasCostWei: ev.actualGasCost.toString(), paymaster: ev.paymaster };
    if (opts.erc7562 && !SEP) {
      const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "debug_traceTransaction", params: [r.transactionHash, { enableMemory: true, disableStorage: true }] }) });
      const tr = ((await res.json()) as { result: { structLogs: StructLog[] } }).result;
      const codeBefore = new Map<string, boolean>();
      for (const a of touchedAddresses(tr.structLogs)) codeBefore.set(a, ((await pub.getCode({ address: a as Address, blockNumber: r.blockNumber - 1n })) ?? "0x").length > 2);
      codeBefore.set(plan.op.sender.toLowerCase(), true); // delegated by this tx's own authorization before validation
      const rep = checkValidation({ trace: tr.structLogs, entryPoint: ep, sender: plan.op.sender, paymaster: opts.pm, hasCode: (a) => codeBefore.get(a.toLowerCase()) ?? false });
      assert.deepEqual(rep.violations, [], JSON.stringify(rep.violations, null, 1));
      log(`${tag}: ERC-7562 validation replay (account + paymaster, ${rep.validationSteps} steps, ${rep.frames} frames): 0 violations`);
      (out as Record<string, unknown>).erc7562 = `0 violations, ${rep.validationSteps} steps`;
    }
    state.done[`exit-${tag}`] = out;
    save();
    return out;
  }

  // ---------- A: scheme 3, token-only, paymaster (signer mode on Sepolia, permissionless on anvil) ----------
  const destA = (state.done.destA as Address | undefined) ?? privateKeyToAccount(generatePrivateKey()).address;
  state.done.destA = destA;
  const pmA = pmOpen ?? pmSigned;
  if (!state.done["exit-A"]) {
    const f = await fees();
    const planA = await buildExit({
      client: pub, chainId, entryPoint: ep, accountImpl: acct, oneTimeKey: key(payA.stealth).oneTimeKey,
      to: destA, tokens: [token], sweepEth: false,
      paymaster: { address: pmA, feeToken: token, validUntil: pmA === pmSigned ? Math.floor(Date.now() / 1000) + 900 : undefined, signer: pmA === pmSigned ? sign : undefined },
      ...f, gas: SEP ? SEPOLIA_GAS : undefined,
    });
    summary.A = await runExit("A", planA, { pm: pmA, erc7562: true });
    const got = await bal(token, destA);
    assert.equal(got, 100n * 10n ** 6n - planA.fee);
    assert.equal(await bal(token, payA.stealth), 0n);
    assert.equal(await pub.getBalance({ address: payA.stealth }), 0n, "stealth never held ETH");
    log(`A  scheme 3 -> fresh ${destA}: ${formatUnits(got, 6)} tUSD, paymaster fee ${formatUnits(planA.fee, 6)} tUSD pulled in postOp, stealth ETH balance 0 throughout`);
  }

  // ---------- B: scheme 1, token-only, signer-mode paymaster ----------
  const destB = (state.done.destB as Address | undefined) ?? privateKeyToAccount(generatePrivateKey()).address;
  state.done.destB = destB;
  if (!state.done["exit-B"]) {
    const f = await fees();
    const planB = await buildExit({
      client: pub, chainId, entryPoint: ep, accountImpl: acct, oneTimeKey: key(payB.stealth).oneTimeKey,
      to: destB, tokens: [token], sweepEth: false,
      paymaster: { address: pmSigned, feeToken: token, validUntil: Math.floor(Date.now() / 1000) + 900, signer: sign },
      ...f, gas: SEP ? SEPOLIA_GAS : undefined,
    });
    summary.B = await runExit("B", planB, { pm: pmSigned, erc7562: true });
    const got = await bal(token, destB);
    assert.equal(got, 40n * 10n ** 6n - planB.fee);
    log(`B  scheme 1 -> fresh ${destB}: ${formatUnits(got, 6)} tUSD via signer-mode paymaster (sponsor co-signed, 15 min window)`);
  }

  // ---------- C: scheme 3, ETH, self-paid prefund; Sepolia: into the real Privacy Pools ETH pool ----------
  if (!state.done["exit-C"]) {
    const f = await fees();
    const kC = key(payC.stealth).oneTimeKey;
    let to: Address;
    let sink: { address: Address; params: Hex } | undefined;
    let pre = 0n;
    if (SEP) {
      const nullifier = BigInt(generatePrivateKey()) % FIELD, secret = BigInt(generatePrivateKey()) % FIELD;
      pre = poseidon2([nullifier, secret]);
      secrets.noteC = { nullifier, secret, precommitment: pre, recovery: payC.stealth, pool: ppCfg![0] };
      saveSecrets();
      const ppSink = "0xc7de5dcf2a097a71897bbe34a8938ef8d04f77cd" as Address; // PrivacyPoolsSink, first Sepolia run
      const params = ppParams(pre, payC.stealth);
      to = (await pub.readContract({ address: ppSink, abi: sinkAbi, functionName: "sinkAddress", args: [params] })) as Address;
      sink = { address: ppSink, params };
    } else {
      to = privateKeyToAccount(generatePrivateKey()).address;
    }
    const planC = await buildExit({
      client: pub, chainId, entryPoint: ep, accountImpl: acct, oneTimeKey: kC, to, tokens: [], sweepEth: true, sink, ...f,
      gas: { verification: SEP ? 250_000n : 120_000n, call: SEP ? 2_000_000n : 200_000n, preVerification: SEP ? 80_000n : 60_000n, pmVerification: 0n, pmPostOp: 0n },
    });
    const out = (await runExit("C", planC, { erc7562: false })) as Record<string, string>;
    summary.C = out;
    if (SEP) {
      const r = await pub.getTransactionReceipt({ hash: out.tx as Hex });
      const depEvt = parseAbiItem("event Deposited(address indexed _depositor, uint256 _commitment, uint256 _label, uint256 _value, uint256 _precommitmentHash)");
      const deps = r.logs
        .filter((l) => l.address.toLowerCase() === ppCfg![0].toLowerCase() && l.topics[0] === toEventSelector(depEvt))
        .map((l) => decodeEventLog({ abi: [depEvt], data: l.data, topics: l.topics }).args as unknown as { _depositor: Address; _commitment: bigint; _label: bigint; _value: bigint; _precommitmentHash: bigint });
      assert.equal(deps.length, 1, "no Deposited event");
      const d = deps[0]!;
      assert.equal(d._precommitmentHash, pre);
      assert.equal(d._commitment, poseidon3([d._value, d._label, pre]));
      assert.equal(d._depositor.toLowerCase(), to.toLowerCase());
      (secrets.noteC as Record<string, unknown>).label = d._label;
      (secrets.noteC as Record<string, unknown>).value = d._value;
      saveSecrets();
      state.done.ppDeposit = { pool: ppCfg![0], clone: to, value: d._value.toString(), commitment: d._commitment.toString() };
      save();
      log(`C  scheme 3 ETH -> PrivacyPoolsSink clone ${to} -> real 0xbow pool: deposited ${formatEther(d._value)} ETH, commitment recomputed from the wallet's note`);
    } else {
      const got = await pub.getBalance({ address: to });
      assert.equal(got, ethAmount - planC.maxCost, "exit moves the balance left after the prefund");
      const left = (await pub.readContract({ address: ep, abi: entryPointAbi, functionName: "balanceOf", args: [payC.stealth] })) as bigint;
      log(`C  scheme 3 ETH -> fresh ${to}: ${formatEther(got)} ETH; the stealth paid its own prefund (no paymaster, nobody funded it); unused prefund ${formatEther(left)} ETH is credited to the stealth's EntryPoint deposit`);
    }
  }

  // ---------- replay protection: the same signed op cannot run twice ----------
  if (!SEP) {
    const f = await fees();
    const planR = await buildExit({ client: pub, chainId, entryPoint: ep, accountImpl: acct, oneTimeKey: key(payA.stealth).oneTimeKey, to: destA, tokens: [token], sweepEth: false, paymaster: { address: pmA, feeToken: token }, ...f });
    planR.op.nonce = 0n; // already used
    const b = bundle([planR], depAddr);
    await assert.rejects(pub.call({ account: depAddr, to: ep, data: b.data, ...(b.authorizationList.length ? { authorizationList: b.authorizationList } : {}), gas: 2_000_000n }), /AA25|AA24|FailedOp/);
    log("R  replaying a used nonce: rejected by the EntryPoint");
  }

  // ---------- accounting ----------
  for (const [name, pm] of [["signer", pmSigned], ...(pmOpen ? [["open", pmOpen]] : [])] as [string, Address][]) {
    const t = (await pub.readContract({ address: pm, abi: paymasterAbi, functionName: "totals" })) as readonly [bigint, bigint, number, number];
    const l = (await pub.readContract({ address: pm, abi: paymasterAbi, functionName: "ledger" })) as readonly [bigint, bigint];
    const d = (await pub.readContract({ address: pm, abi: paymasterAbi, functionName: "getDeposit" })) as bigint;
    const feeBal = await bal(token, pm);
    assert.equal(feeBal, t[1], "fees collected = fee-token balance");
    assert.equal(l[0], 0n, "no bad debt");
    log(`paymaster ${name}: ops ${t[2]}, failed ${t[3]}, gas sponsored ${formatEther(t[0])} ETH (pre-postOp), fees collected ${formatUnits(t[1], 6)} tUSD, bad debt 0, EntryPoint deposit ${formatEther(d)} ETH`);
    state.done[`totals-${name}`] = { ops: t[2], failed: t[3], sponsoredWei: t[0].toString(), fees: t[1].toString(), deposit: d.toString() };
  }
  if (SEP) {
    const b = await pub.getBalance({ address: depAddr });
    state.done.spent = formatEther(BigInt(state.startBalance!) - b);
  }
  save();
  log(`EXIT4337 ${NET.toUpperCase()} OK`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => anvil?.kill());
