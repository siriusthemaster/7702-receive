// D-106: EIP-7702 plus EIP-8141 gasless stealth receive, end to end on a local anvil MAINNET FORK.
//
// Flow: a one-time ERC-5564 stealth address that starts empty receives real mainnet USDC (forked state) and an
// Announcement on the canonical ERC-5564 announcer; the receiver finds it with the view key; the sponsored sweep is
// built as the split EIP-8141 frame transaction (validated by the local model, LocalFrameSink, because anvil has no
// 0x06 transactions) and executed as its EIP-7702 equivalent: one type-4 transaction from the sponsor carrying the
// stealth key's authorization and a call to PinnedSweepEntry7702.sweep. The sponsor pays all gas; the stealth EOA
// never holds ETH and pays the sponsor in USDC. Three negative cases, each a mined transaction with status 0:
//   1. replayed authorization (nonce already used) is skipped by the node, so the sweep reverts NotDelegated;
//   2. authorization for a wrong chain id is skipped, so the sweep reverts NotDelegated;
//   3. the delegate's code changes after the authorization was signed, so the sweep reverts DelegateCodeHashMismatch.
//
// Safety: anvil runs on 127.0.0.1 with --chain-id 31337 (not 1), so nothing signed here is valid on mainnet. The fork
// URL is only read from. All keys are throwaway keys derived from fixed labels. Nothing is broadcast to a public network.
// Run: FORK_URL=<mainnet rpc> npm run e2e:fork8141   (optional FORK_BLOCK=<n>, GAS_OUT=<path>)
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import {
  concatHex,
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  defineChain,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  parseAbi,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type SignedAuthorization,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { PINNED_RUNTIME_CODEHASHES, runtimeCodeHash } from "../src/delegateGuard.js";
import { ANNOUNCER, announcementEvent, signSweep, type Sweep } from "../src/receive.js";
import { checkAnnouncement, deriveStealthAddress, fromPrivateKeys, stealthPrivateKey } from "../src/stealth.js";
import { LocalFrameSink, planSponsoredSweep } from "../src/watch8141.js";

export const MAINNET_USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
export const LOCAL_CHAIN_ID = 31337;
export const WRONG_CHAIN_ID = LOCAL_CHAIN_ID + 1;
const GAS_LIMIT = 400_000n;

const OUT = new URL("../../contracts/out/", import.meta.url);
const artifact = (p: string) => {
  const j = JSON.parse(readFileSync(new URL(p, OUT), "utf8"));
  return { bytecode: j.bytecode.object as Hex, deployed: j.deployedBytecode.object as Hex, abi: j.abi };
};
export const FORK_ARTIFACTS = ["StealthSweep7702.sol/StealthSweep7702.json", "PinnedSweepEntry7702.sol/PinnedSweepEntry7702.json"];

const usdcAbi = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const announcerAbi = parseAbi(["function announce(uint256,address,bytes,bytes)"]);
const sweepTuple =
  "(address to,address[] tokens,bool sweepEth,address feeToken,uint256 fee,address feeRecipient,uint256 nonce,uint256 deadline)";
const entryAbi = parseAbi([
  `function sweep(address stealth, ${sweepTuple} s, bytes sig)`,
  "function delegateOf(address) view returns (address)",
  "error NotDelegated(address stealth)",
  "error DelegateCodeHashMismatch(address delegate, bytes32 codehash)",
  "error FeeNotToSponsor(address feeRecipient, address sponsor)",
]);
const sweepNonceAbi = parseAbi(["function sweepNonce() view returns (uint256)"]);

/** Throwaway key from a fixed label (deterministic runs, never funded anywhere but this local fork). */
const key = (label: string): Hex => keccak256(toHex(`D-106 throwaway ${label}`));

export function startForkAnvil(port: number, forkUrl: string, forkBlock?: string, bin = process.env.ANVIL ?? "anvil"): Promise<ChildProcess> {
  const args = ["--fork-url", forkUrl, "--chain-id", String(LOCAL_CHAIN_ID), "--host", "127.0.0.1", "--port", String(port)];
  if (forkBlock) args.push("--fork-block-number", forkBlock);
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    const onData = (d: Buffer) => {
      buf += d.toString();
      if (buf.includes("Listening on")) {
        p.stdout!.off("data", onData);
        p.stdout!.resume();
        resolve(p);
      }
    };
    p.stdout!.on("data", onData);
    p.stderr!.resume();
    p.once("error", reject);
    p.once("exit", (code) => reject(new Error(`anvil exited (${code}) before listening: ${buf.slice(-400)}`)));
  });
}

export type GasRow = { path: string; txType: "eip1559" | "eip7702"; status: "success" | "reverted"; gasUsed: string; note: string; revert?: string };

export type ForkResult = {
  fork: { url: "redacted"; block: string; localChainId: number; anvil: string };
  stealth: Address;
  receiver: Address;
  sponsor: Address;
  startedEmpty: { eth: bigint; usdc: bigint; code: Hex | undefined; nonce: number };
  received: bigint;
  fee: bigint;
  after: { stealthEth: bigint; stealthUsdc: bigint; receiverUsdc: bigint; sponsorUsdcGain: bigint; sponsorEthSpent: bigint; stealthCode: Hex | undefined; stealthNonce: number };
  frame8141: { accepted: boolean; payerFrame: number; frames: string[]; txHash: Hex; sigHash: Hex; anvilOn0x06: string };
  negatives: { replayedAuthorization: Neg; wrongChainId: Neg & { controlSweepOk: boolean }; changedDelegateCodeHash: Neg & { pinnedAtSign: boolean; codehashAfter: Hex } };
  gas: GasRow[];
};
type Neg = { status: "reverted" | "success"; revert: string; fundsUntouched: boolean; codeAfter: Hex | undefined; nonceAfter: number };

export async function runFork7702x8141(p: { port: number; forkUrl: string; forkBlock?: string }): Promise<ForkResult> {
  const anvil = await startForkAnvil(p.port, p.forkUrl, p.forkBlock);
  const chain = defineChain({ id: LOCAL_CHAIN_ID, name: "anvil-mainnet-fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [`http://127.0.0.1:${p.port}`] } } });
  const transport = http(`http://127.0.0.1:${p.port}`);
  const pub = createPublicClient({ chain, transport });
  const rpc = (method: string, params: unknown[]) => pub.request({ method: method as never, params: params as never });
  const gas: GasRow[] = [];
  try {
    if ((await pub.getChainId()) !== LOCAL_CHAIN_ID) throw new Error("local chain id override did not apply");
    const forkBlock = (await pub.getBlockNumber()).toString();
    const anvilVersion = String(await rpc("web3_clientVersion", []));
    const usdcCode = await pub.getCode({ address: MAINNET_USDC });
    const annCode = await pub.getCode({ address: ANNOUNCER });
    if (!usdcCode || !annCode) throw new Error("fork does not carry mainnet USDC and the ERC-5564 announcer");

    const sponsorAcct = privateKeyToAccount(key("sponsor"));
    const payerAcct = privateKeyToAccount(key("payer"));
    const receiver = privateKeyToAccount(key("receiver main")).address;
    for (const a of [sponsorAcct.address, payerAcct.address]) await rpc("anvil_setBalance", [a, toHex(10n ** 19n)]);
    const sponsor = createWalletClient({ account: sponsorAcct, chain, transport });
    const payer = createWalletClient({ account: payerAcct, chain, transport });

    const mined = async (hash: Hex, path: string, txType: GasRow["txType"], note: string, expect: "success" | "reverted" = "success") => {
      const r = await pub.waitForTransactionReceipt({ hash, pollingInterval: 50 });
      gas.push({ path, txType, status: r.status, gasUsed: r.gasUsed.toString(), note });
      if (r.status !== expect) throw new Error(`${path}: expected ${expect}, got ${r.status}`);
      return r;
    };
    /** Why a reverted tx reverted: re-run it as eth_call at the parent block of its receipt. */
    const revertReason = async (data: Hex, block: bigint) => {
      try {
        await pub.call({ account: sponsorAcct.address, to: entry, data, blockNumber: block - 1n });
        return "no revert in replay call";
      } catch (e) {
        // anvil returns the revert data inside the message ("custom error 0x<selector>: <args>")
        const m = /custom error (0x[0-9a-f]{8}): ?([0-9a-f]*)/i.exec((e as Error).message);
        const raw = m ? (`${m[1]}${m[2]}` as Hex) : undefined;
        if (!raw) return `unknown: ${(e as Error).message.split("\n")[0]}`;
        const d = decodeErrorResult({ abi: entryAbi, data: raw });
        return `${d.errorName}(${(d.args ?? []).map(String).join(",")})`;
      }
    };

    // Deploy the reviewed delegate and the sponsor entry (pin = default-build runtime code hash).
    const sweepArt = artifact(FORK_ARTIFACTS[0]!);
    const entryArt = artifact(FORK_ARTIFACTS[1]!);
    const pin = PINNED_RUNTIME_CODEHASHES.StealthSweep7702 as Hex;
    const deploy = async (bytecode: Hex, path: string) => (await mined(await sponsor.sendTransaction({ data: bytecode }), path, "eip1559", "setup")).contractAddress!;
    const delegate = getAddress(await deploy(sweepArt.bytecode, "deploy_StealthSweep7702"));
    const entry = getAddress(await deploy(concatHex([entryArt.bytecode, encodeAbiParameters([{ type: "bytes32" }], [pin])]), "deploy_PinnedSweepEntry7702"));
    if (runtimeCodeHash((await pub.getCode({ address: delegate }))!) !== pin) throw new Error("deployed delegate does not match the pin");

    // Payer side: fund the payer with forked mainnet USDC (local state write only).
    const usdcBal = (a: Address) => pub.readContract({ address: MAINNET_USDC, abi: usdcAbi, functionName: "balanceOf", args: [a] });
    await rpc("anvil_dealERC20", [payerAcct.address, MAINNET_USDC, toHex(1_000_000_000n)]);
    if ((await usdcBal(payerAcct.address)) !== 1_000_000_000n) throw new Error("anvil_dealERC20 did not fund the payer");

    const keys = fromPrivateKeys(key("receiver spend"), key("receiver view"));
    const pay = async (eph: string, amount: bigint, label: string) => {
      const pm = deriveStealthAddress(keys.metaAddress, key(eph));
      const stealth = getAddress(pm.stealthAddress);
      await mined(await payer.writeContract({ address: MAINNET_USDC, abi: usdcAbi, functionName: "transfer", args: [stealth, amount] }), `receive_usdc_transfer${label}`, "eip1559", "payer sends mainnet USDC to the one-time address");
      const ar = await mined(
        await payer.writeContract({ address: ANNOUNCER, abi: announcerAbi, functionName: "announce", args: [1n, stealth, pm.ephemeralPublicKey, toHex(pm.viewTag, { size: 1 })] }),
        `announce_erc5564${label}`,
        "eip1559",
        "canonical ERC-5564 announcer on the fork",
      );
      // Receiver side: find it from the Announcement log with the view key, derive the one-time key.
      const logs = await pub.getLogs({ address: ANNOUNCER, event: announcementEvent, blockHash: ar.blockHash });
      const log = logs.find((l) => getAddress(l.args.stealthAddress!) === stealth)!;
      const m = checkAnnouncement(keys, { stealthAddress: log.args.stealthAddress!, ephemeralPublicKey: log.args.ephemeralPubKey!, viewTag: Number(BigInt(log.args.metadata!.slice(0, 4))) });
      if (!m.match) throw new Error("view key did not match the announcement");
      const stealthKey = stealthPrivateKey(keys.pSpend, m.sharedHash!);
      if (privateKeyToAccount(stealthKey).address !== stealth) throw new Error("derived one-time key does not control the stealth address");
      return { stealth, stealthKey };
    };
    const state = async (a: Address) => ({ eth: await pub.getBalance({ address: a }), usdc: await usdcBal(a), code: await pub.getCode({ address: a }), nonce: await pub.getTransactionCount({ address: a }) });

    const fee = 1_000_000n; // 1 USDC
    const signedSweep = async (stealthKey: Hex, sweepNonce: bigint, chainId = LOCAL_CHAIN_ID) => {
      const sw: Sweep = { to: receiver, tokens: [MAINNET_USDC], sweepEth: false, feeToken: MAINNET_USDC, fee, feeRecipient: sponsorAcct.address, nonce: sweepNonce, deadline: 2n ** 40n };
      return signSweep({ stealthKey, chainId, sweep: sw });
    };
    const sweepCall = (it: Awaited<ReturnType<typeof signedSweep>>) => encodeFunctionData({ abi: entryAbi, functionName: "sweep", args: [it.stealth, it.sweep, it.sig] });
    const auth = (stealthKey: Hex, address: Address, nonce: number, chainId = LOCAL_CHAIN_ID): Promise<SignedAuthorization> =>
      privateKeyToAccount(stealthKey).signAuthorization({ address, chainId, nonce });
    const type4 = (authorizationList: SignedAuthorization[], to: Address, data: Hex) => sponsor.sendTransaction({ authorizationList, to, data, gas: GAS_LIMIT });

    // ---------------------------------------------------------------- happy path
    const A = await pay("eph A", 100_000_000n, "");
    const startedEmpty = await (async () => {
      // state right before the payment is the fork's state of a never-used address; re-read at the payment's parent block
      const b = (await pub.getBlockNumber()) - 2n;
      return {
        eth: await pub.getBalance({ address: A.stealth, blockNumber: b }),
        usdc: await pub.readContract({ address: MAINNET_USDC, abi: usdcAbi, functionName: "balanceOf", args: [A.stealth], blockNumber: b }),
        code: await pub.getCode({ address: A.stealth, blockNumber: b }),
        nonce: await pub.getTransactionCount({ address: A.stealth, blockNumber: b }),
      };
    })();
    if (startedEmpty.eth !== 0n || startedEmpty.usdc !== 0n || startedEmpty.code || startedEmpty.nonce !== 0) throw new Error("stealth address did not start empty");
    const received = await usdcBal(A.stealth);

    // EIP-8141 split sponsor layout for this sweep, through the local model (anvil cannot decode 0x06).
    const sink = new LocalFrameSink(BigInt(LOCAL_CHAIN_ID), { sponsor: sponsorAcct.address, feeToken: MAINNET_USDC, minFee: fee });
    const plan = await planSponsoredSweep({ chainId: BigInt(LOCAL_CHAIN_ID), nonce: 0n, stealthAddress: A.stealth, stealthKey: A.stealthKey, token: MAINNET_USDC, balance: received, receiver, sponsor: sponsorAcct.address, fee });
    await sink.submit(plan.raw);
    let anvilOn0x06 = "accepted";
    try {
      await rpc("eth_sendRawTransaction", [plan.raw]);
    } catch (e) {
      anvilOn0x06 = `rejected: ${(e as Error).message.split("\n")[0]}`;
    }

    // EIP-7702 execution of the same sweep: stealth authorization + entry.sweep, sent and paid by the sponsor.
    const sponsorEth0 = await pub.getBalance({ address: sponsorAcct.address });
    const sponsorUsdc0 = await usdcBal(sponsorAcct.address);
    const itA = await signedSweep(A.stealthKey, 0n);
    const authA0 = await auth(A.stealthKey, delegate, 0);
    const rA = await mined(await type4([authA0], entry, sweepCall(itA)), "sponsored_sweep_type4_with_authorization", "eip7702", "authorization + PinnedSweepEntry7702.sweep, fee 1 USDC to sponsor");
    const sA = await state(A.stealth);
    const after = {
      stealthEth: sA.eth,
      stealthUsdc: sA.usdc,
      receiverUsdc: await usdcBal(receiver),
      sponsorUsdcGain: (await usdcBal(sponsorAcct.address)) - sponsorUsdc0,
      sponsorEthSpent: sponsorEth0 - (await pub.getBalance({ address: sponsorAcct.address })),
      stealthCode: sA.code,
      stealthNonce: sA.nonce,
    };
    if (after.sponsorEthSpent !== rA.gasUsed * rA.effectiveGasPrice) throw new Error("sponsor ETH spend is not exactly the sweep gas");

    // ---------------------------------------------------------------- negative 1: replayed authorization
    // A clears its delegation (authorization nonce 1 to address(0)), receives again, then someone replays the old
    // nonce-0 authorization to re-arm the sweep delegate. The node skips it; the entry finds no designator.
    await mined(await type4([await auth(A.stealthKey, zeroAddress, 1)], sponsorAcct.address, "0x"), "clear_delegation_type4", "eip7702", "authorization to address(0), nonce 1");
    if (await pub.getCode({ address: A.stealth })) throw new Error("delegation was not cleared");
    await mined(await payer.writeContract({ address: MAINNET_USDC, abi: usdcAbi, functionName: "transfer", args: [A.stealth, 5_000_000n] }), "receive_usdc_transfer_again", "eip1559", "second payment to A after clearing");
    const itA1 = await signedSweep(A.stealthKey, 1n); // fresh, valid Sweep: only the authorization is stale
    const dataReplay = sweepCall(itA1);
    const rReplay = await mined(await type4([authA0], entry, dataReplay), "negative_replayed_authorization", "eip7702", "old nonce-0 authorization replayed", "reverted");
    const sA2 = await state(A.stealth);
    const replayedAuthorization: Neg = { status: rReplay.status, revert: await revertReason(dataReplay, rReplay.blockNumber), fundsUntouched: sA2.usdc === 5_000_000n, codeAfter: sA2.code, nonceAfter: sA2.nonce };

    // ---------------------------------------------------------------- negative 2: wrong chain id
    const B = await pay("eph B", 50_000_000n, "_B");
    const itB = await signedSweep(B.stealthKey, 0n);
    const dataB = sweepCall(itB);
    const rWrong = await mined(await type4([await auth(B.stealthKey, delegate, 0, WRONG_CHAIN_ID)], entry, dataB), "negative_wrong_chain_id", "eip7702", `authorization signed for chain ${WRONG_CHAIN_ID}`, "reverted");
    const sB = await state(B.stealth);
    const wrongReason = await revertReason(dataB, rWrong.blockNumber);
    // Control: the same Sweep with an authorization for this chain goes through.
    const rCtl = await mined(await type4([await auth(B.stealthKey, delegate, 0)], entry, dataB), "sponsored_sweep_type4_control_B", "eip7702", "same Sweep, authorization for the local chain id");
    const wrongChainId = { status: rWrong.status, revert: wrongReason, fundsUntouched: sB.usdc === 50_000_000n, codeAfter: sB.code, nonceAfter: sB.nonce, controlSweepOk: rCtl.status === "success" && (await usdcBal(B.stealth)) === 0n };

    // ---------------------------------------------------------------- negative 3: changed delegate code hash
    // A second deployment of the reviewed delegate passes the wallet's pin check when C signs. Before the sweep lands,
    // the code at that address changes (one metadata byte; anvil_setCode stands in for any code change at a delegate
    // address). The authorization is still valid and applies; the entry's code hash pin refuses the sweep.
    const C = await pay("eph C", 20_000_000n, "_C");
    const delegate2 = getAddress(await deploy(sweepArt.bytecode, "deploy_StealthSweep7702_second"));
    const pinnedAtSign = runtimeCodeHash((await pub.getCode({ address: delegate2 }))!) === pin;
    const authC = await auth(C.stealthKey, delegate2, 0);
    const itC = await signedSweep(C.stealthKey, 0n);
    const code2 = (await pub.getCode({ address: delegate2 }))!;
    const last = Number.parseInt(code2.slice(-2), 16) ^ 0x01;
    const changed = `${code2.slice(0, -2)}${last.toString(16).padStart(2, "0")}` as Hex;
    await rpc("anvil_setCode", [delegate2, changed]);
    const dataC = sweepCall(itC);
    const rHash = await mined(await type4([authC], entry, dataC), "negative_changed_delegate_codehash", "eip7702", "valid authorization, delegate code changed after signing", "reverted");
    const sC = await state(C.stealth);
    const changedDelegateCodeHash = {
      status: rHash.status,
      revert: await revertReason(dataC, rHash.blockNumber + 1n), // the designator is in place from this tx on
      fundsUntouched: sC.usdc === 20_000_000n,
      codeAfter: sC.code,
      nonceAfter: sC.nonce,
      pinnedAtSign,
      codehashAfter: keccak256(changed),
    };
    for (const row of gas) {
      if (row.path === "negative_replayed_authorization") row.revert = replayedAuthorization.revert;
      if (row.path === "negative_wrong_chain_id") row.revert = wrongChainId.revert;
      if (row.path === "negative_changed_delegate_codehash") row.revert = changedDelegateCodeHash.revert;
    }

    return {
      fork: { url: "redacted", block: forkBlock, localChainId: LOCAL_CHAIN_ID, anvil: anvilVersion },
      stealth: A.stealth,
      receiver,
      sponsor: sponsorAcct.address,
      startedEmpty,
      received,
      fee,
      after,
      frame8141: {
        accepted: sink.accepted.length === 1,
        payerFrame: sink.accepted[0]!.payerFrame,
        frames: plan.tx.frames.map((f) => ["DEFAULT", "VERIFY", "SENDER", "PROOF"][f.mode]!),
        txHash: plan.hashes.txHash,
        sigHash: plan.hashes.sigHash,
        anvilOn0x06,
      },
      negatives: { replayedAuthorization, wrongChainId, changedDelegateCodeHash },
      gas,
    };
  } finally {
    anvil.kill();
  }
}

const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2);

if (import.meta.url === `file://${process.argv[1]}`) {
  const forkUrl = process.env.FORK_URL;
  if (!forkUrl) throw new Error("set FORK_URL to a mainnet RPC (read only; nothing is sent to it)");
  const r = await runFork7702x8141({ port: Number(process.env.PORT ?? 9300 + Math.floor(Math.random() * 300)), forkUrl, forkBlock: process.env.FORK_BLOCK });
  const out = process.env.GAS_OUT ?? new URL("./fork7702-8141-gas.json", import.meta.url).pathname;
  writeFileSync(
    out,
    json({
      task: "D-106",
      label: "measured on a local anvil mainnet fork (chain id overridden to 31337); not mainnet, not devnet",
      fork: r.fork,
      eip8141: { note: "model only: anvil rejects 0x06; no EIP-8141 gas is measured", ...r.frame8141 },
      gas: r.gas,
    }) + "\n",
  );
  console.log(json({ ...r, gasJson: out }));
}
