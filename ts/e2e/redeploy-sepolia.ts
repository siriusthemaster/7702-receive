// Redeploy the fixed (44b1af7) StealthSweepAccount + SweepPaymaster on Sepolia, without a
// paymaster stake. Sponsored A' is submitted with EntryPoint.handleOps from the demo
// deployer (public bundlers will reject an unstaked paymaster). C' is self-paid.
//
//   CONFIRM_NETWORK=11155111 SEPOLIA_RPC_URL=... npx tsx e2e/redeploy-sepolia.ts
//
// Demo keys: e2e/.demo-keys.json (git-ignored). Public run state: e2e/redeploy-sepolia-state.json.
// One-time keys stay in memory or are re-derived from announcements + the git-ignored notes.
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
  parseEther,
  toEventSelector,
  toFunctionSelector,
  encodeDeployData,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { sepolia } from "viem/chains";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ANNOUNCER, announcementEvent, moduleAbi } from "../src/receive.js";
import { entryPointAbi } from "../src/aa.js";
import {
  ENTRYPOINT_V08,
  buildExit,
  bundle,
  oneTimeKeys,
  SEPOLIA_GAS,
  paymasterAbi,
  payTo,
  scheme3Keys,
  userOperationEvent,
  type ExitPlan,
} from "../src/exit4337.js";
import { generateStealthKeys } from "../src/stealth.js";
import * as s3 from "../../../../t876/erc8441-ts/src/index.ts";

if (process.env.CONFIRM_NETWORK !== "11155111") throw new Error("set CONFIRM_NETWORK=11155111");
const RPC = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const TOKEN = "0x8091feebc7bde64d7328ec2df3271401cb9ea9ae" as Address; // existing TestUSD
const MODULE = "0xda848cc6524fdbfacdc94ef368915b735b742717" as Address;
const PP_RECIPIENT = "0xdaB66BA1Ef052109568537B14F9201b37E4213D5" as Address;
const PP_WITHDRAW_WEI = 1_282_536_099_735_702n;
const MAX_SPEND = parseEther("0.02");
const TX_GAS_CAP = 16_000_000n;
const HANDLE_OPS_GAS = 3_500_000n;

const OUT = new URL("../../contracts/out/", import.meta.url);
const art = (file: string, name: string) => {
  const base = file.split("/").pop()!;
  const cands = [`${file}/${name}.json`, `${base}/${name}.json`, `${base}/${name}.default.json`, `${base}/${name}.ir.json`];
  const hit = cands.find((c) => { try { readFileSync(new URL(c, OUT)); return true; } catch { return false; } });
  if (!hit) throw new Error(`artifact not found: ${file} ${name}`);
  const j = JSON.parse(readFileSync(new URL(hit, OUT), "utf8"));
  return { abi: j.abi, bytecode: j.bytecode.object as Hex };
};

const DEMO_FILE = new URL("./.demo-keys.json", import.meta.url);
const STATE_FILE = new URL("./redeploy-sepolia-state.json", import.meta.url);
const SECRET_STATE = new URL("./.demo-sepolia-notes.json", import.meta.url);
const log = (...a: unknown[]) => console.log(...a);
const link = (h: Hex) => `https://sepolia.etherscan.io/tx/${h}`;

type State = {
  startBalance?: string;
  deployed: Record<string, Address>;
  txs: { label: string; hash: Hex; status: string; gasUsed: string }[];
  done: Record<string, unknown>;
};
const state: State = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : { deployed: {}, txs: [], done: {} };
const save = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 1) + "\n");

const keys = JSON.parse(readFileSync(DEMO_FILE, "utf8")) as { deployer: Hex; pmSigner: Hex; scheme3Master: Hex };
const transport = http(RPC, { retryCount: 6, retryDelay: 800, timeout: 60_000 });
const pub = createPublicClient({ chain: sepolia, transport }) as PublicClient;
const dep = createWalletClient({ chain: sepolia, transport, account: privateKeyToAccount(keys.deployer) });
const depAddr = dep.account.address;
const pmSigner = privateKeyToAccount(keys.pmSigner);
const erc20 = parseAbi([
  "function mint(address,uint256)",
  "function balanceOf(address) view returns (uint256)",
]);
const announcerAbi = parseAbi(["function announce(uint256 schemeId, address stealthAddress, bytes ephemeralPubKey, bytes metadata)"]);

async function settle(block: bigint) {
  let ok = 0;
  for (let i = 0; i < 60 && ok < 3; i++) {
    const n = await pub.getBlockNumber({ cacheTime: 0 });
    if (n >= block) ok++;
    else { ok = 0; await sleep(1000); }
  }
}

async function send(label: string, fn: () => Promise<Hex>, gasLimit?: bigint): Promise<TransactionReceipt> {
  const chainId = await pub.getChainId();
  assert.equal(chainId, 11155111, "wrong chain — refusing to send");
  const bal = await pub.getBalance({ address: depAddr });
  assert.ok(BigInt(state.startBalance!) - bal <= MAX_SPEND, "Sepolia budget exceeded");
  if (gasLimit && gasLimit > TX_GAS_CAP) throw new Error(`${label}: gas ${gasLimit} exceeds Sepolia cap ${TX_GAS_CAP}`);
  const hash = await fn();
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 240_000 });
  await settle(r.blockNumber);
  state.txs.push({ label, hash, status: r.status, gasUsed: r.gasUsed.toString() });
  save();
  log(`${r.status === "success" ? "ok " : "FAIL"} ${label} | gas ${r.gasUsed} | status ${r.status} | ${link(hash)}`);
  if (r.status !== "success") throw new Error(`${label} reverted`);
  return r;
}

async function deployOnce(name: string, file: string, contract: string, args: unknown[] = []): Promise<Address> {
  if (state.deployed[name]) return state.deployed[name]!;
  const a = art(file, contract);
  const data = encodeDeployData({ abi: a.abi, bytecode: a.bytecode, args });
  const est = await pub.estimateGas({ account: depAddr, data });
  log(`estimate deploy ${name}: ${est} gas`);
  if (est > TX_GAS_CAP) throw new Error(`deploy ${name} estimate ${est} exceeds Sepolia cap`);
  const r = await send(`deploy ${name}`, () => dep.deployContract({ abi: a.abi, bytecode: a.bytecode, args, gas: est + est / 10n } as never));
  assert.ok(r.contractAddress, `no contract address for ${name}`);
  const code = await pub.getCode({ address: r.contractAddress! });
  assert.ok((code ?? "0x").length > 2, `${name} has no code`);
  state.deployed[name] = r.contractAddress!;
  save();
  return r.contractAddress!;
}

function opResult(r: TransactionReceipt, ep: Address) {
  const evs = r.logs
    .filter((l) => l.address.toLowerCase() === ep.toLowerCase() && l.topics[0] === toEventSelector(userOperationEvent))
    .map((l) => decodeEventLog({ abi: [userOperationEvent], data: l.data, topics: l.topics }).args);
  assert.equal(evs.length, 1, "expected one UserOperationEvent");
  return evs[0]!;
}

async function fees() {
  const b = await pub.getBlock({ blockTag: "latest" });
  const base = b.baseFeePerGas ?? 1_000_000n;
  const prio = 1_000_000n;
  // Floor at 0.1 gwei so a short fee spike cannot strand a signed op; unused prefund is refunded.
  const floor = 100_000_000n;
  const maxFeePerGas = (base * 3n + prio > floor ? base * 3n + prio : floor);
  return { maxFeePerGas, maxPriorityFeePerGas: prio > 1_000_000n ? prio : 1_000_000n };
}

const balOf = (token: Address, a: Address) =>
  pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [a] }) as Promise<bigint>;

async function main() {
  const chainId = await pub.getChainId();
  assert.equal(chainId, 11155111, "wrong chain");
  const start = await pub.getBalance({ address: depAddr });
  log(`demo deployer ${depAddr}: ${formatEther(start)} ETH`);
  log(`paymaster signer: ${pmSigner.address}`);
  if (depAddr.toLowerCase() !== "0xdad6bdc890953058b5b58838eee1c81ecc25fd0e") {
    throw new Error(`unexpected demo deployer ${depAddr}`);
  }
  state.startBalance ??= start.toString();
  save();

  const ep = ENTRYPOINT_V08;
  const acct = await deployOnce("StealthSweepAccount", "StealthSweepAccount.sol", "StealthSweepAccount", [ep]);
  const cfg = {
    module: MODULE,
    sweepSelector: toFunctionSelector(moduleAbi[0] as never),
    accountImpl: acct,
    feeToken: TOKEN,
    minFee: 100_000n,
    feePerEth: 3000n * 10n ** 6n,
    maxCostPerOp: parseEther("0.01"),
    maxTokens: 4n,
    maxStrikes: 3n,
    signer: pmSigner.address,
  };
  const pm = await deployOnce("SweepPaymaster (signer mode)", "SweepPaymaster.sol", "SweepPaymaster", [ep, cfg]);
  log(`EntryPoint v0.8 ${ep} | StealthSweepAccount ${acct} | SweepPaymaster ${pm} (UNSTAKED)`);

  const stake = (await pub.readContract({
    address: ep,
    abi: parseAbi(["function getDepositInfo(address) view returns (uint256 deposit,bool staked,uint112 stake,uint32 unstakeDelaySec,uint48 withdrawTime)"]),
    functionName: "getDepositInfo",
    args: [pm],
  })) as readonly [bigint, boolean, bigint, number, number];
  log(`paymaster stake: ${formatEther(stake[2])} ETH, staked=${stake[1]}, unstakeDelay=${stake[3]}`);
  assert.equal(stake[2], 0n, "this run must not stake the paymaster");

  const r3 = scheme3Keys(Uint8Array.from(Buffer.from(keys.scheme3Master.slice(2), "hex")));
  const secrets: Record<string, unknown> = existsSync(SECRET_STATE) ? JSON.parse(readFileSync(SECRET_STATE, "utf8")) : {};
  if (!secrets.scheme1) secrets.scheme1 = generateStealthKeys();
  const saveSecrets = () => writeFileSync(SECRET_STATE, JSON.stringify(secrets, (_, v) => (typeof v === "bigint" ? v.toString() : v), 1), { mode: 0o600 });
  saveSecrets();

  async function pay(tag: string, amountToken: bigint, amountEth: bigint) {
    if (state.done[`pay-${tag}`]) return state.done[`pay-${tag}`] as { stealth: Address; block: string };
    const p = payTo({ schemeId: 3, metaAddress: r3.metaAddress });
    if (amountToken) {
      await send(`${tag}: mint ${formatUnits(amountToken, 6)} tUSD to one-time address`, () =>
        dep.writeContract({ address: TOKEN, abi: erc20, functionName: "mint", args: [p.stealthAddress, amountToken] }));
    }
    if (amountEth) {
      await send(`${tag}: send ${formatEther(amountEth)} ETH to one-time address`, () =>
        dep.sendTransaction({ to: p.stealthAddress, value: amountEth }));
    }
    const md = amountToken ? s3.erc20TransferMetadata(p.viewTag, TOKEN, amountToken) : s3.nativeTransferMetadata(p.viewTag, amountEth);
    const r = await send(`${tag}: ERC-5564 announce, schemeId 3`, () =>
      dep.writeContract({ address: ANNOUNCER, abi: announcerAbi, functionName: "announce", args: [p.schemeId, p.stealthAddress, p.ephemeralPubKey as Hex, toHex(md)] }));
    const out = { stealth: p.stealthAddress, block: r.blockNumber.toString() };
    state.done[`pay-${tag}`] = out;
    save();
    return out;
  }

  const payA = await pay("A'", 100n * 10n ** 6n, 0n);

  async function scanKey(stealth: Address, tag: string) {
    const label = `${tag}: ERC-5564 announce, schemeId 3`;
    const tx = state.txs.find((t) => t.label === label);
    if (!tx) throw new Error(`no announce tx recorded for ${tag}`);
    const r = await pub.getTransactionReceipt({ hash: tx.hash });
    const f = oneTimeKeys(
      r.logs
        .filter((l) => l.address.toLowerCase() === ANNOUNCER.toLowerCase())
        .map((l) => ({ topics: l.topics as Hex[], data: l.data, blockNumber: r.blockNumber })),
      { scheme3: r3 },
    );
    const hit = f.find((x) => x.stealthAddress.toLowerCase() === stealth.toLowerCase());
    if (!hit) throw new Error(`scan missed ${stealth} in ${tx.hash}`);
    return hit;
  }

  const keyA = await scanKey(payA.stealth, "A'");
  const destA = (state.done.destA as Address | undefined) ?? privateKeyToAccount(generatePrivateKey()).address;
  state.done.destA = destA;
  save();

  const sign = async (h: Hex) => pmSigner.signMessage({ message: { raw: h } });

  async function runExit(tag: string, plan: ExitPlan) {
    if (state.done[`exit-${tag}`]) return state.done[`exit-${tag}`] as Record<string, string>;
    const b = bundle([plan], depAddr);
    const nAuth = b.authorizationList.length;
    // Simulate before sending.
    await pub.call({
      account: depAddr,
      to: ep,
      data: b.data,
      gas: HANDLE_OPS_GAS,
      ...(nAuth ? { authorizationList: b.authorizationList } : {}),
    });
    const r = await send(`${tag}: handleOps (${nAuth ? `type-4, ${nAuth} authorization` : "already delegated"})`, () =>
      dep.sendTransaction({
        to: ep,
        data: b.data,
        gas: HANDLE_OPS_GAS,
        ...(nAuth ? { authorizationList: b.authorizationList } : {}),
      }));
    const ev = opResult(r, ep);
    assert.equal(ev.success, true, `${tag}: op reverted`);
    assert.equal(ev.userOpHash, plan.userOpHash, "userOpHash mismatch");
    const code = await pub.getCode({ address: plan.op.sender });
    assert.equal(code?.toLowerCase(), concat(["0xef0100", acct]).toLowerCase(), "sender not delegated to StealthSweepAccount");
    const out = {
      tx: r.transactionHash,
      status: r.status,
      txGas: r.gasUsed.toString(),
      opGas: ev.actualGasUsed.toString(),
      actualGasCostWei: ev.actualGasCost.toString(),
      paymaster: ev.paymaster,
    };
    state.done[`exit-${tag}`] = out;
    save();
    return out;
  }

  // A': sponsored token exit. Deposit exactly the UserOp maxCost, then handleOps from the deployer.
  if (!state.done["exit-A'"]) {
    const f = await fees();
    const planA = await buildExit({
      client: pub, chainId, entryPoint: ep, accountImpl: acct, oneTimeKey: keyA.oneTimeKey,
      to: destA, tokens: [TOKEN], sweepEth: false,
      paymaster: { address: pm, feeToken: TOKEN, validUntil: Math.floor(Date.now() / 1000) + 900, signer: sign },
      ...f, gas: SEPOLIA_GAS,
    });
    log(`A' maxCost (paymaster deposit): ${formatEther(planA.maxCost)} ETH; fee ${formatUnits(planA.fee, 6)} tUSD`);
    const already = (await pub.readContract({ address: pm, abi: paymasterAbi, functionName: "getDeposit" })) as bigint;
    if (already < planA.maxCost) {
      const need = planA.maxCost - already;
      await send(`paymaster EntryPoint deposit ${formatEther(need)} ETH (A' maxCost)`, () =>
        dep.writeContract({ address: pm, abi: paymasterAbi, functionName: "deposit", value: need }));
    }
    state.done["deposit-A'"] = planA.maxCost.toString();
    save();
    await runExit("A'", planA);
    const got = await balOf(TOKEN, destA);
    assert.equal(got, 100n * 10n ** 6n - planA.fee, "A' dest token balance");
    assert.equal(await balOf(TOKEN, payA.stealth), 0n);
    log(`A'  scheme 3 -> fresh ${destA}: ${formatUnits(got, 6)} tUSD, fee ${formatUnits(planA.fee, 6)} tUSD`);
  }

  // C': self-paid ETH exit to a fresh address (not another Privacy Pools deposit).
  // Lock fee params into state before funding so a resume cannot change maxCost.
  if (!state.done["fees-C'"]) {
    const fC0 = await fees();
    const planCCost = (SEPOLIA_GAS.verification + SEPOLIA_GAS.call + SEPOLIA_GAS.preVerification) * fC0.maxFeePerGas;
    state.done["fees-C'"] = { maxFeePerGas: fC0.maxFeePerGas.toString(), maxPriorityFeePerGas: fC0.maxPriorityFeePerGas.toString(), fund: (planCCost + parseEther("0.0002")).toString() };
    save();
  }
  const feesCStored = state.done["fees-C'"] as { maxFeePerGas: string; maxPriorityFeePerGas: string; fund: string };
  const fC = { maxFeePerGas: BigInt(feesCStored.maxFeePerGas), maxPriorityFeePerGas: BigInt(feesCStored.maxPriorityFeePerGas) };
  const fundC = BigInt(feesCStored.fund);
  const payC = await pay("C'", 0n, fundC);
  const keyC = await scanKey(payC.stealth, "C'");
  const destC = (state.done.destC as Address | undefined) ?? privateKeyToAccount(generatePrivateKey()).address;
  state.done.destC = destC;
  save();
  if (!state.done["exit-C'"]) {
    const planC = await buildExit({
      client: pub, chainId, entryPoint: ep, accountImpl: acct, oneTimeKey: keyC.oneTimeKey,
      to: destC, tokens: [], sweepEth: true, ...fC,
      gas: { verification: SEPOLIA_GAS.verification, call: SEPOLIA_GAS.call, preVerification: SEPOLIA_GAS.preVerification, pmVerification: 0n, pmPostOp: 0n },
    });
    log(`C' maxCost (self-paid prefund): ${formatEther(planC.maxCost)} ETH; stealth funded with ${formatEther(fundC)} ETH`);
    assert.equal(planC.maxCost + parseEther("0.0002"), fundC, "C' funding must equal maxCost + 0.0002");
    await runExit("C'", planC);
    const got = await pub.getBalance({ address: destC });
    assert.equal(got, fundC - planC.maxCost, "C' dest should receive the ETH left after prefund");
    log(`C'  scheme 3 ETH -> fresh ${destC}: ${formatEther(got)} ETH (self-paid, no paymaster)`);
  }

  // ERC-5564 announcement for the earlier Privacy Pools withdrawal recipient, if cheap.
  if (!state.done["announce-pp-withdraw"]) {
    const notes = JSON.parse(readFileSync(SECRET_STATE, "utf8")) as { ppWithdraw?: { recipient: string; ephemeralPublicKey: Hex; viewTag: number } };
    const w = notes.ppWithdraw;
    if (!w || w.recipient.toLowerCase() !== PP_RECIPIENT.toLowerCase()) {
      log("skip announcement: no matching ppWithdraw note for", PP_RECIPIENT);
    } else {
      const md = toHex(s3.nativeTransferMetadata(w.viewTag, PP_WITHDRAW_WEI));
      const est = await pub.estimateContractGas({
        address: ANNOUNCER, abi: announcerAbi, functionName: "announce",
        args: [1n, PP_RECIPIENT, w.ephemeralPublicKey, md], account: depAddr,
      });
      log(`estimate ERC-5564 announce for ${PP_RECIPIENT}: ${est} gas`);
      if (est <= 100_000n) {
        await send(`ERC-5564 announce scheme 1 for PP withdrawal recipient`, () =>
          dep.writeContract({ address: ANNOUNCER, abi: announcerAbi, functionName: "announce", args: [1n, PP_RECIPIENT, w.ephemeralPublicKey, md], gas: est + 20_000n }));
        state.done["announce-pp-withdraw"] = { recipient: PP_RECIPIENT, schemeId: 1 };
        save();
      } else {
        log("skip announcement: estimated gas not cheap");
      }
    }
  }

  const end = await pub.getBalance({ address: depAddr });
  const spent = BigInt(state.startBalance!) - end;
  const depositLeft = (await pub.readContract({ address: pm, abi: paymasterAbi, functionName: "getDeposit" })) as bigint;
  state.done.totals = {
    start: state.startBalance,
    end: end.toString(),
    spent: spent.toString(),
    spentEth: formatEther(spent),
    paymasterDepositLeft: depositLeft.toString(),
    paymasterStaked: false,
  };
  save();
  log(`spent ${formatEther(spent)} ETH; deployer now ${formatEther(end)} ETH; paymaster deposit left ${formatEther(depositLeft)} ETH (unstaked)`);
  log("REDEPLOY SEPOLIA OK");
}

main().catch((e) => {
  console.error(e instanceof Error ? (e.stack ?? e.message) : e);
  process.exitCode = 1;
});
