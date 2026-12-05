// Stake the redesigned SweepPaymaster on Sepolia (1 ETH, 86400s), top up its EntryPoint
// deposit to 0.05 ETH, then submit a sponsored A'-style UserOp through a public bundler.
//
//   CONFIRM_NETWORK=11155111 SEPOLIA_RPC_URL=... npx tsx e2e/stake-bundle-sepolia.ts
//
// Sepolia only. Demo keys from e2e/.demo-keys.json (git-ignored). Never prints keys.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import {
  concat,
  createPublicClient,
  createWalletClient,
  formatEther,
  formatUnits,
  hexToBigInt,
  http,
  parseAbi,
  parseEther,
  slice,
  size,
  toFunctionSelector,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { sepolia } from "viem/chains";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ANNOUNCER, announcementEvent, moduleAbi } from "../src/receive.js";
import {
  ENTRYPOINT_V08,
  buildExit,
  oneTimeKeys,
  SEPOLIA_GAS,
  payTo,
  scheme3Keys,
  type ExitPlan,
} from "../src/exit4337.js";
import * as s3 from "../../../../t876/erc8441-ts/src/index.ts";

if (process.env.CONFIRM_NETWORK !== "11155111") throw new Error("set CONFIRM_NETWORK=11155111");
const RPC = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const TOKEN = "0x8091feebc7bde64d7328ec2df3271401cb9ea9ae" as Address;
const MODULE = "0xda848cc6524fdbfacdc94ef368915b735b742717" as Address;
const ACCT = "0xF4E801C29453f3a5511562Efa0Cc0b8a572d7391" as Address;
const PM = "0xfaFA252eE2829A9d61100d9252706EB75f23bF14" as Address;
const DEP_EXPECTED = "0xDAD6bDc890953058b5B58838eeE1C81ecC25Fd0e";
const STAKE = parseEther("1");
const UNSTAKE_DELAY = 86400;
const DEPOSIT_TARGET = parseEther("0.05");
const MAX_SPEND = parseEther("1.1"); // 1 ETH stake + 0.05 deposit + gas headroom
const EP = ENTRYPOINT_V08;

const BUNDLERS: { name: string; url: string; needsKey?: boolean }[] = [
  { name: "Pimlico public", url: "https://public.pimlico.io/v2/11155111/rpc" },
  { name: "Candide public", url: "https://api.candide.dev/public/v3/11155111" },
  { name: "Etherspot testnet v2", url: "https://testnet-rpc.etherspot.io/v2/11155111", needsKey: true },
];

const DEMO_FILE = new URL("./.demo-keys.json", import.meta.url);
const STATE_FILE = new URL("./stake-bundle-sepolia-state.json", import.meta.url);
const SECRET_STATE = new URL("./.demo-sepolia-notes.json", import.meta.url);
const log = (...a: unknown[]) => console.log(...a);
const link = (h: Hex) => `https://sepolia.etherscan.io/tx/${h}`;

type State = {
  startBalance?: string;
  txs: { label: string; hash: Hex; status: string; gasUsed: string }[];
  done: Record<string, unknown>;
  bundlers: Record<string, unknown>;
};
const state: State = existsSync(STATE_FILE)
  ? JSON.parse(readFileSync(STATE_FILE, "utf8"))
  : { txs: [], done: {}, bundlers: {} };
const save = () => writeFileSync(STATE_FILE, JSON.stringify(state, (_, v) => (typeof v === "bigint" ? v.toString() : v), 1) + "\n");

const keys = JSON.parse(readFileSync(DEMO_FILE, "utf8")) as { deployer: Hex; pmSigner: Hex; scheme3Master: Hex };
const transport = http(RPC, { retryCount: 6, retryDelay: 800, timeout: 60_000 });
const pub = createPublicClient({ chain: sepolia, transport }) as PublicClient;
const dep = createWalletClient({ chain: sepolia, transport, account: privateKeyToAccount(keys.deployer) });
const depAddr = dep.account.address;
const pmSigner = privateKeyToAccount(keys.pmSigner);
const pmAbi = parseAbi([
  "function addStake(uint32 unstakeDelaySec) payable",
  "function deposit() payable",
  "function getDeposit() view returns (uint256)",
  "function owner() view returns (address)",
]);
const erc20 = parseAbi(["function mint(address,uint256)", "function balanceOf(address) view returns (uint256)"]);
const announcerAbi = parseAbi(["function announce(uint256 schemeId, address stealthAddress, bytes ephemeralPubKey, bytes metadata)"]);
const epInfoAbi = parseAbi([
  "function getDepositInfo(address) view returns (uint256 deposit, bool staked, uint112 stake, uint32 unstakeDelaySec, uint48 withdrawTime)",
]);

async function settle(block: bigint) {
  let ok = 0;
  for (let i = 0; i < 60 && ok < 3; i++) {
    const n = await pub.getBlockNumber({ cacheTime: 0 });
    if (n >= block) ok++;
    else { ok = 0; await sleep(1000); }
  }
}

async function send(label: string, fn: () => Promise<Hex>) {
  const chainId = await pub.getChainId();
  assert.equal(chainId, 11155111, "wrong chain — refusing to send");
  const bal = await pub.getBalance({ address: depAddr });
  assert.ok(BigInt(state.startBalance!) - bal <= MAX_SPEND, "Sepolia budget exceeded");
  const hash = await fn();
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 240_000 });
  await settle(r.blockNumber);
  state.txs.push({ label, hash, status: r.status, gasUsed: r.gasUsed.toString() });
  save();
  log(`${r.status === "success" ? "ok " : "FAIL"} ${label} | gas ${r.gasUsed} | ${link(hash)}`);
  if (r.status !== "success") throw new Error(`${label} reverted`);
  return r;
}

async function depositInfo() {
  return pub.readContract({ address: EP, abi: epInfoAbi, functionName: "getDepositInfo", args: [PM] }) as Promise<
    readonly [bigint, boolean, bigint, number, number]
  >;
}

async function rpc(url: string, method: string, params: unknown[], timeoutMs = 30_000): Promise<any> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: ac.signal,
    });
    const j = await r.json() as any;
    return j;
  } finally {
    clearTimeout(t);
  }
}

const hexn = (v: bigint | number) => toHex(v);
const sl = (h: Hex, a: number, b?: number) => slice(h, a, b) as Hex;

function toRpc(plan: ExitPlan) {
  const op = plan.op;
  const u: any = {
    sender: op.sender,
    nonce: hexn(op.nonce),
    factory: "0x7702",
    callData: op.callData,
    verificationGasLimit: hexn(hexToBigInt(sl(op.accountGasLimits, 0, 16))),
    callGasLimit: hexn(hexToBigInt(sl(op.accountGasLimits, 16, 32))),
    preVerificationGas: hexn(op.preVerificationGas),
    maxPriorityFeePerGas: hexn(hexToBigInt(sl(op.gasFees, 0, 16))),
    maxFeePerGas: hexn(hexToBigInt(sl(op.gasFees, 16, 32))),
    signature: op.signature,
  };
  if (size(op.paymasterAndData) >= 52) {
    u.paymaster = sl(op.paymasterAndData, 0, 20);
    u.paymasterVerificationGasLimit = hexn(hexToBigInt(sl(op.paymasterAndData, 20, 36)));
    u.paymasterPostOpGasLimit = hexn(hexToBigInt(sl(op.paymasterAndData, 36, 52)));
    u.paymasterData = sl(op.paymasterAndData, 52);
  }
  const a = plan.authorization as any;
  if (a) {
    u.eip7702Auth = {
      address: a.address,
      chainId: hexn(a.chainId),
      nonce: hexn(a.nonce),
      r: hexn(hexToBigInt(a.r)),
      s: hexn(hexToBigInt(a.s)),
      yParity: hexn(a.yParity),
    };
  }
  return u;
}

async function main() {
  const chainId = await pub.getChainId();
  assert.equal(chainId, 11155111, "wrong chain");
  if (depAddr.toLowerCase() !== DEP_EXPECTED.toLowerCase()) throw new Error(`unexpected deployer ${depAddr}`);
  const start = await pub.getBalance({ address: depAddr });
  log(`demo deployer ${depAddr}: ${formatEther(start)} ETH`);
  log(`paymaster ${PM}; signer ${pmSigner.address}`);
  state.startBalance ??= start.toString();
  save();

  const owner = (await pub.readContract({
    address: PM,
    abi: parseAbi(["function owner() view returns (address)"]),
    functionName: "owner",
  })) as Address;
  assert.equal(owner.toLowerCase(), depAddr.toLowerCase(), "deployer is not paymaster owner");

  // 1. addStake(86400) with 1 ETH, then top up deposit to 0.05 ETH
  if (!state.done.staked) {
    await send(`paymaster addStake(86400) 1 ETH`, () =>
      dep.writeContract({ address: PM, abi: pmAbi, functionName: "addStake", args: [UNSTAKE_DELAY], value: STAKE }));
    state.done.staked = true;
    save();
  }
  const afterStake = await depositInfo();
  log(`after stake: deposit=${formatEther(afterStake[0])} staked=${afterStake[1]} stake=${formatEther(afterStake[2])} unstakeDelaySec=${afterStake[3]} withdrawTime=${afterStake[4]}`);
  assert.equal(afterStake[1], true, "staked != true");
  assert.equal(afterStake[2], STAKE, "stake != 1 ETH");
  assert.equal(Number(afterStake[3]), UNSTAKE_DELAY, "unstakeDelaySec != 86400");

  if (!state.done.depositTopUp) {
    const need = DEPOSIT_TARGET > afterStake[0] ? DEPOSIT_TARGET - afterStake[0] : 0n;
    if (need > 0n) {
      await send(`paymaster deposit top-up ${formatEther(need)} ETH (target 0.05)`, () =>
        dep.writeContract({ address: PM, abi: pmAbi, functionName: "deposit", value: need }));
    }
    state.done.depositTopUp = true;
    save();
  }
  const info = await depositInfo();
  state.done.getDepositInfo = {
    deposit: info[0].toString(),
    staked: info[1],
    stake: info[2].toString(),
    unstakeDelaySec: Number(info[3]),
    withdrawTime: Number(info[4]),
  };
  save();
  log(`getDepositInfo: deposit=${formatEther(info[0])} staked=${info[1]} stake=${formatEther(info[2])} unstakeDelaySec=${info[3]} withdrawTime=${info[4]}`);
  assert.equal(info[1], true);
  assert.equal(info[2], STAKE);
  assert.equal(Number(info[3]), UNSTAKE_DELAY);
  assert.ok(info[0] >= DEPOSIT_TARGET - 10n, "deposit below target"); // tiny tolerance unused

  // 2+3. Probe bundlers, build a sponsored A'-style op, submit through a public bundler
  for (const b of BUNDLERS) {
    if (b.needsKey) {
      const probe = await rpc(b.url, "eth_supportedEntryPoints", []).catch((e) => ({ error: { message: String(e) } }));
      state.bundlers[b.name] = { url: b.url, probe: probe.result ?? probe.error ?? probe, note: "needs API key; not used for send" };
      save();
      log(`bundler ${b.name}: needs API key; probe=${JSON.stringify(probe.result ?? probe.error ?? probe)}`);
      continue;
    }
    const probe = await rpc(b.url, "eth_supportedEntryPoints", []).catch((e) => ({ error: { message: String(e) } }));
    const eps: string[] = (probe.result ?? []).map((x: string) => x.toLowerCase());
    const supports = eps.includes(EP.toLowerCase());
    state.bundlers[b.name] = { url: b.url, supportedEntryPoints: probe.result ?? probe.error, supportsEntryPointV08: supports };
    save();
    log(`bundler ${b.name}: supports v0.8=${supports}; eps=${JSON.stringify(probe.result ?? probe.error)}`);
  }

  const r3 = scheme3Keys(Uint8Array.from(Buffer.from(keys.scheme3Master.slice(2), "hex")));

  async function payA() {
    if (state.done["pay-A2"]) return state.done["pay-A2"] as { stealth: Address; block: string; announceTx: Hex };
    const p = payTo({ schemeId: 3, metaAddress: r3.metaAddress });
    await send(`A2: mint 100 tUSD to one-time address`, () =>
      dep.writeContract({ address: TOKEN, abi: erc20, functionName: "mint", args: [p.stealthAddress, 100n * 10n ** 6n] }));
    const md = s3.erc20TransferMetadata(p.viewTag, TOKEN, 100n * 10n ** 6n);
    const r = await send(`A2: ERC-5564 announce, schemeId 3`, () =>
      dep.writeContract({ address: ANNOUNCER, abi: announcerAbi, functionName: "announce", args: [p.schemeId, p.stealthAddress, p.ephemeralPubKey as Hex, toHex(md)] }));
    const out = { stealth: p.stealthAddress, block: r.blockNumber.toString(), announceTx: r.transactionHash };
    state.done["pay-A2"] = out;
    save();
    return out;
  }

  const pay = await payA();
  const announceReceipt = await pub.getTransactionReceipt({ hash: (state.done["pay-A2"] as any).announceTx ?? state.txs.find((t) => t.label.startsWith("A2: ERC-5564"))!.hash });
  const found = oneTimeKeys(
    announceReceipt.logs.filter((l) => l.address.toLowerCase() === ANNOUNCER.toLowerCase()).map((l) => ({ topics: l.topics as Hex[], data: l.data, blockNumber: announceReceipt.blockNumber })),
    { scheme3: r3 },
  );
  const keyFound = found.find((x) => x.stealthAddress.toLowerCase() === pay.stealth.toLowerCase());
  if (!keyFound) throw new Error("scan missed A2 stealth");
  const keyA = keyFound;
  const dest = (state.done.destA2 as Address | undefined) ?? privateKeyToAccount(generatePrivateKey()).address;
  state.done.destA2 = dest;
  save();

  const sign = async (h: Hex) => pmSigner.signMessage({ message: { raw: h } });

  async function feesFor(url: string) {
    const gas = await rpc(url, "pimlico_getUserOperationGasPrice", []);
    if (gas.result?.fast) {
      return {
        maxFeePerGas: BigInt(gas.result.fast.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(gas.result.fast.maxPriorityFeePerGas),
      };
    }
    const b = await pub.getBlock({ blockTag: "latest" });
    const base = b.baseFeePerGas ?? 1_000_000n;
    // Public bundlers often want substantially higher tips than the raw base fee.
    const prio = 50_000_000n; // 0.05 gwei
    const floor = 100_000_000n;
    const maxFeePerGas = base * 3n + prio > floor ? base * 3n + prio : floor;
    return { maxFeePerGas, maxPriorityFeePerGas: prio };
  }

  async function buildPlan(url: string, gas = SEPOLIA_GAS) {
    const f = await feesFor(url);
    log(`fees for ${url}: maxFee=${f.maxFeePerGas} prio=${f.maxPriorityFeePerGas} pvg=${gas.preVerification}`);
    return buildExit({
      client: pub, chainId, entryPoint: EP, accountImpl: ACCT, oneTimeKey: keyA.oneTimeKey,
      to: dest, tokens: [TOKEN], sweepEth: false,
      paymaster: { address: PM, feeToken: TOKEN, validUntil: Math.floor(Date.now() / 1000) + 1800, signer: sign },
      ...f, gas,
    });
  }

  function parsePvgMin(err: any): bigint | undefined {
    const m = JSON.stringify(err ?? {}).match(/preVerificationGas[^"]{0,80}(0x[0-9a-fA-F]+)/i);
    return m ? BigInt(m[1]!) : undefined;
  }

  function gasFromEstimate(est: any, fallback = { ...SEPOLIA_GAS, preVerification: 300_000n }) {
    const g = { ...fallback };
    const r = est?.result ?? est;
    if (!r || typeof r !== "object") return g;
    const num = (x: any) => (x !== undefined && x !== null ? BigInt(x) : undefined);
    g.verification = num(r.verificationGasLimit) ?? g.verification;
    g.call = num(r.callGasLimit) ?? g.call;
    g.preVerification = num(r.preVerificationGas) ?? g.preVerification;
    g.pmVerification = num(r.paymasterVerificationGasLimit) ?? g.pmVerification;
    g.pmPostOp = num(r.paymasterPostOpGasLimit) ?? g.pmPostOp;
    // never go below a bundler-friendly PVG floor
    if (g.preVerification < 300_000n) g.preVerification = 300_000n;
    return g;
  }

  if (!state.done["exit-A2"]) {
    const publicOnes = BUNDLERS.filter((b) => !b.needsKey);
    let included: { name: string; userOpHash: Hex; tx?: Hex; status?: string } | undefined;
    for (const b of publicOnes) {
      if (included) break;
      try {
        // First estimate with a bundler-friendly PVG floor, then rebuild (signatures depend on gas).
        let gas = { ...SEPOLIA_GAS, preVerification: 300_000n };
        let plan = await buildPlan(b.url, gas);
        let userOp = toRpc(plan);
        const est = await rpc(b.url, "eth_estimateUserOperationGas", [userOp, EP]);
        log(`${b.name} eth_estimateUserOperationGas:`, JSON.stringify(est.result ?? est.error));
        state.bundlers[b.name] = { ...(state.bundlers[b.name] as object), estimate: est.result ?? est.error };
        save();
        if (est.result) {
          gas = gasFromEstimate(est);
          plan = await buildPlan(b.url, gas);
          userOp = toRpc(plan);
        } else {
          const pvgMin = parsePvgMin(est.error);
          if (pvgMin && pvgMin > gas.preVerification) {
            gas = { ...gas, preVerification: pvgMin };
            plan = await buildPlan(b.url, gas);
            userOp = toRpc(plan);
          }
        }
        let sent = await rpc(b.url, "eth_sendUserOperation", [userOp, EP], 60_000);
        log(`${b.name} eth_sendUserOperation:`, JSON.stringify(sent.result ?? sent.error));
        const pvgMin = parsePvgMin(sent.error);
        if (sent.error && pvgMin && pvgMin > gas.preVerification) {
          log(`${b.name}: bumping preVerificationGas to ${pvgMin} and retrying`);
          gas = { ...gas, preVerification: pvgMin + pvgMin / 10n };
          plan = await buildPlan(b.url, gas);
          userOp = toRpc(plan);
          sent = await rpc(b.url, "eth_sendUserOperation", [userOp, EP], 60_000);
          log(`${b.name} eth_sendUserOperation retry:`, JSON.stringify(sent.result ?? sent.error));
        }
        state.bundlers[b.name] = { ...(state.bundlers[b.name] as object), send: sent.result ?? sent.error, userOpHash: sent.result };
        save();
        if (sent.error) continue;
        const userOpHash = sent.result as Hex;
        // Poll receipt up to ~3 minutes
        let receipt: any;
        for (let i = 0; i < 36; i++) {
          const rec = await rpc(b.url, "eth_getUserOperationReceipt", [userOpHash]);
          if (rec.result) { receipt = rec.result; break; }
          if (rec.error && !String(rec.error.message ?? "").includes("not found")) {
            log(`${b.name} receipt error:`, JSON.stringify(rec.error));
          }
          await sleep(5000);
        }
        if (!receipt) {
          log(`${b.name}: sent ${userOpHash} but no receipt after polling`);
          state.bundlers[b.name] = { ...(state.bundlers[b.name] as object), receipt: "timeout" };
          save();
          continue;
        }
        const txHash = (receipt.receipt?.transactionHash ?? receipt.transactionHash) as Hex;
        const ok = receipt.success === true || receipt.receipt?.status === "0x1" || receipt.receipt?.status === 1;
        log(`${b.name}: included tx ${txHash} success=${ok}`);
        state.bundlers[b.name] = { ...(state.bundlers[b.name] as object), receipt: { txHash, success: receipt.success, status: receipt.receipt?.status } };
        save();
        if (ok && txHash) {
          const onchain = await pub.getTransactionReceipt({ hash: txHash });
          assert.equal(onchain.status, "success", "bundler tx not status 1");
          const got = (await pub.readContract({ address: TOKEN, abi: erc20, functionName: "balanceOf", args: [dest] })) as bigint;
          log(`dest ${dest} tUSD: ${formatUnits(got, 6)}`);
          state.done["exit-A2"] = {
            bundler: b.name,
            userOpHash,
            tx: txHash,
            status: onchain.status,
            dest,
            destTusd: got.toString(),
            fee: plan.fee.toString(),
          };
          save();
          included = { name: b.name, userOpHash, tx: txHash, status: onchain.status };
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log(`${b.name} exception:`, msg);
        state.bundlers[b.name] = { ...(state.bundlers[b.name] as object), exception: msg };
        save();
      }
    }
    if (!included) {
      log("No public bundler included the op. Leaving a record; not falling back to direct handleOps.");
    }
  }

  const end = await pub.getBalance({ address: depAddr });
  const spent = BigInt(state.startBalance!) - end;
  const finalInfo = await depositInfo();
  state.done.totals = {
    start: state.startBalance,
    end: end.toString(),
    spent: spent.toString(),
    spentEth: formatEther(spent),
    getDepositInfo: {
      deposit: finalInfo[0].toString(),
      staked: finalInfo[1],
      stake: finalInfo[2].toString(),
      unstakeDelaySec: Number(finalInfo[3]),
      withdrawTime: Number(finalInfo[4]),
    },
  };
  save();
  log(`spent ${formatEther(spent)} ETH; deployer now ${formatEther(end)} ETH`);
  log("STAKE+BUNDLE SEPOLIA DONE");
}

main().catch((e) => {
  console.error(e instanceof Error ? (e.stack ?? e.message) : e);
  process.exitCode = 1;
});
