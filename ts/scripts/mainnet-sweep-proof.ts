// D-107: mainnet proof harness for the Gasless Atomic Stealth Sweep (Option A: EIP-7702 type-4 + PinnedSweepEntry7702).
// Author: Sirius (@siriusthemaster).
//
// This script NEVER broadcasts to a public network and NEVER signs anything valid on mainnet:
// - every client pointed at MAINNET_RPC or FORK_URL goes through readOnlyTransport (src/sweepProof.ts), which refuses
//   eth_sendRawTransaction, eth_sendTransaction, signing and every non-read method before a request leaves the process;
// - writes go only to a local anvil fork on 127.0.0.1 started by this script with --chain-id 31337, and the script
//   checks host and chain id before the first write; keys are throwaway keys from fixed labels.
// Sirius signs and sends the live sweep with his own tooling. This script then turns its tx hash into the proof.
//
// Commands (run from ts/):
//   MAINNET_RPC=<rpc> [DELEGATE=0x.. ENTRY=0x.. STEALTH=0x.. SPONSOR=0x.. TOKEN=0x..] npx tsx scripts/mainnet-sweep-proof.ts preflight
//   FORK_URL=<rpc> [FORK_BLOCK=<n>] [OUT=<path>] npx tsx scripts/mainnet-sweep-proof.ts dryrun
//   MAINNET_RPC=<rpc> TX_HASH=0x.. ENTRY=0x.. [OUT=<path>] npx tsx scripts/mainnet-sweep-proof.ts prove
// Each command prints one forward-only status line per step to stderr and the canonical JSON artifact to stdout
// (and to OUT when set). Exit code 0 only when every check passes.
import { readFileSync, writeFileSync } from "node:fs";
import {
  concatHex,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { FlowStatus } from "../src/flowStatus.js";
import { signSweep, type Sweep } from "../src/receive.js";
import { deriveStealthAddress, fromPrivateKeys, checkAnnouncement, stealthPrivateKey } from "../src/stealth.js";
import { startForkAnvil, LOCAL_CHAIN_ID } from "../e2e/fork7702-8141.js";
import {
  AUTHOR,
  MAINNET_CHAIN_ID,
  MAINNET_USDC,
  PINNED_DELEGATE_CODEHASH,
  buildSweepProof,
  canonicalJson,
  mainnetPreflight,
  readOnlyTransport,
  withDigest,
} from "../src/sweepProof.js";

export const DRYRUN_SCHEMA = "eph.sweep-dryrun/v1";
const GAS_LIMIT = 400_000n;
const BLOCK_STEP = 12n; // seconds between the dry-run's local blocks (fixed, so block hashes repeat run to run)

const OUT_DIR = new URL("../../contracts/out/", import.meta.url);
const artifact = (p: string) => {
  const j = JSON.parse(readFileSync(new URL(p, OUT_DIR), "utf8"));
  return j.bytecode.object as Hex;
};
export const DRYRUN_ARTIFACTS = ["StealthSweep7702.sol/StealthSweep7702.json", "PinnedSweepEntry7702.sol/PinnedSweepEntry7702.json"];

const usdcAbi = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const sweepTuple =
  "(address to,address[] tokens,bool sweepEth,address feeToken,uint256 fee,address feeRecipient,uint256 nonce,uint256 deadline)";
const entryCallAbi = parseAbi([`function sweep(address stealth, ${sweepTuple} s, bytes sig)`]);

/** Throwaway key from a fixed label: deterministic, funded only on the local fork. */
const key = (label: string): Hex => keccak256(toHex(`D-107 throwaway ${label}`));

/** Forward-only status line printer: one line per applied transition, regressions are dropped (src/flowStatus.ts). */
export function statusLine(id: string, sink: (s: string) => void = (s) => process.stderr.write(s + "\n")) {
  const fs = new FlowStatus({ stuckAfter: 1_000_000 });
  const lines: string[] = [];
  return {
    step(to: "seen" | "requested" | "submitted" | "included" | "done" | "failed", at: bigint | number, note: string) {
      const t = fs.advance("sweep", id, to, Number(at), note);
      if (!t.applied) return;
      const l = fs.line("sweep", id);
      lines.push(l);
      sink(`status: ${l}`);
    },
    lines,
  };
}

const assertLocal = (url: string, chainId: number) => {
  const u = new URL(url);
  if (u.hostname !== "127.0.0.1" || chainId !== LOCAL_CHAIN_ID) throw new Error(`refusing to write: ${u.hostname} chain ${chainId} is not the local fork`);
};

export type DryRun = Record<string, unknown> & { ok: boolean; digest: Hex };

/**
 * Anvil mainnet-fork dry run of the exact Option A sweep: fresh one-time stealth EOA receives mainnet USDC, read-only
 * preflight (through readOnlyTransport) on the fork, one sponsor type-4 tx with the stealth authorization and
 * PinnedSweepEntry7702.sweep, then the proof is built from the tx hash exactly as `prove` does for mainnet.
 */
export async function runDryRun(p: { port: number; forkUrl: string; forkBlock?: string; log?: (s: string) => void }): Promise<DryRun> {
  const anvil = await startForkAnvil(p.port, p.forkUrl, p.forkBlock);
  const url = `http://127.0.0.1:${p.port}`;
  const chain = defineChain({ id: LOCAL_CHAIN_ID, name: "anvil-mainnet-fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [url] } } });
  const pub = createPublicClient({ chain, transport: http(url) });
  const ro = createPublicClient({ chain, transport: readOnlyTransport(url) });
  const rpc = (method: string, params: unknown[]) => pub.request({ method: method as never, params: params as never });
  try {
    const chainId = await pub.getChainId();
    assertLocal(url, chainId);
    const forkHead = await pub.getBlock({ blockTag: "latest" });
    let ts = forkHead.timestamp;
    const nextBlock = async () => {
      ts += BLOCK_STEP;
      await rpc("evm_setNextBlockTimestamp", [toHex(ts)]);
    };

    const sponsorAcct = privateKeyToAccount(key("sponsor"));
    const payerAcct = privateKeyToAccount(key("payer"));
    const receiver = privateKeyToAccount(key("receiver main")).address;
    for (const a of [sponsorAcct.address, payerAcct.address]) await rpc("anvil_setBalance", [a, toHex(10n ** 19n)]);
    const sponsor = createWalletClient({ account: sponsorAcct, chain, transport: http(url) });
    const payer = createWalletClient({ account: payerAcct, chain, transport: http(url) });
    const mine = async (send: () => Promise<Hex>) => {
      await nextBlock();
      const h = await send();
      const r = await pub.waitForTransactionReceipt({ hash: h, pollingInterval: 50 });
      if (r.status !== "success") throw new Error(`setup tx ${h} reverted`);
      return r;
    };

    // Reviewed delegate and entry, deployed on the fork (mainnet has none yet; `preflight` reports them pending).
    const delegate = getAddress((await mine(() => sponsor.sendTransaction({ data: artifact(DRYRUN_ARTIFACTS[0]!) }))).contractAddress!);
    const entry = getAddress(
      (await mine(() => sponsor.sendTransaction({ data: concatHex([artifact(DRYRUN_ARTIFACTS[1]!), encodeAbiParameters([{ type: "bytes32" }], [PINNED_DELEGATE_CODEHASH])]) }))).contractAddress!,
    );

    // Receive: payer sends forked mainnet USDC to a fresh one-time ERC-5564 address; receiver derives its key.
    const keys = fromPrivateKeys(key("receiver spend"), key("receiver view"));
    const pm = deriveStealthAddress(keys.metaAddress, key("eph"));
    const stealth = getAddress(pm.stealthAddress);
    const m = checkAnnouncement(keys, { stealthAddress: pm.stealthAddress, ephemeralPublicKey: pm.ephemeralPublicKey, viewTag: pm.viewTag });
    if (!m.match) throw new Error("view key did not match");
    const stealthKey = stealthPrivateKey(keys.pSpend, m.sharedHash!);
    if (privateKeyToAccount(stealthKey).address !== stealth) throw new Error("derived key does not control the stealth address");
    await rpc("anvil_dealERC20", [payerAcct.address, MAINNET_USDC, toHex(1_000_000_000n)]);
    const amount = 100_000_000n;
    await mine(() => payer.writeContract({ address: MAINNET_USDC, abi: usdcAbi, functionName: "transfer", args: [stealth, amount] }));

    const st = statusLine(stealth, p.log);
    // Preflight on the fork through the read-only transport, same code path as mainnet `preflight`.
    const pre = await mainnetPreflight(ro, { chainId: LOCAL_CHAIN_ID, token: MAINNET_USDC, delegate, entry, stealth, sponsor: sponsorAcct.address }, "anvil mainnet fork (chain id 31337), not mainnet");
    st.step("seen", pre.block.number, pre.ready ? "preflight ready" : "preflight not ready");
    if (!pre.ready) throw new Error(`fork preflight not ready: ${canonicalJson(pre.checks.filter((c) => !c.ok))}`);
    // Guard self-test: the read-only client must refuse a send.
    let guardRefusedSend = false;
    try {
      await ro.request({ method: "eth_sendRawTransaction" as never, params: ["0x00"] as never });
    } catch (e) {
      guardRefusedSend = (e as Error).name === "ReadOnlyViolation" || /read-only transport refused/.test((e as Error).message);
    }

    // Sign: stealth authorization (nonce 0, chain 31337) and the Sweep (fee 1 USDC to the sponsor).
    const fee = 1_000_000n;
    const sw: Sweep = { to: receiver, tokens: [MAINNET_USDC], sweepEth: false, feeToken: MAINNET_USDC, fee, feeRecipient: sponsorAcct.address, nonce: 0n, deadline: 2n ** 40n };
    const item = await signSweep({ stealthKey, chainId: LOCAL_CHAIN_ID, sweep: sw });
    const auth = await privateKeyToAccount(stealthKey).signAuthorization({ address: delegate, chainId: LOCAL_CHAIN_ID, nonce: 0 });
    st.step("requested", pre.block.number, "authorization and Sweep signed (local chain id)");

    assertLocal(url, await pub.getChainId());
    await nextBlock();
    const txHash = await sponsor.sendTransaction({ authorizationList: [auth], to: entry, data: encodeFunctionData({ abi: entryCallAbi, functionName: "sweep", args: [item.stealth, item.sweep, item.sig] }), gas: GAS_LIMIT });
    st.step("submitted", pre.block.number, `type-4 ${txHash} to local fork`);
    const r = await pub.waitForTransactionReceipt({ hash: txHash, pollingInterval: 50 });
    st.step("included", r.blockNumber, `block ${r.blockNumber} status ${r.status}`);
    // A late duplicate event must not move the line back (forward-only rule).
    st.step("submitted", r.blockNumber, "late duplicate submitted event");

    const proof = withDigest(await buildSweepProof(ro, { txHash, entry, expectedChainId: LOCAL_CHAIN_ID, label: "anvil mainnet fork (chain id 31337), not mainnet" }));
    // Negatives: the same tx must fail the proof under a different pin or a different expected chain id.
    const failing = (x: { checks: { name: string; ok: boolean }[] }) => x.checks.filter((c) => !c.ok).map((c) => c.name);
    const wrongPin = keccak256(toHex("D-107 not the reviewed delegate"));
    const negWrongPin = failing(await buildSweepProof(ro, { txHash, entry, expectedChainId: LOCAL_CHAIN_ID, label: "negative", pin: wrongPin }));
    const negWrongChain = failing(await buildSweepProof(ro, { txHash, entry, expectedChainId: MAINNET_CHAIN_ID, label: "negative" }));
    const negatives = {
      wrongPin: { pin: wrongPin, failingChecks: negWrongPin, rejected: negWrongPin.includes("delegate_extcodehash_pinned") && negWrongPin.includes("entry_pin_matches") },
      wrongExpectedChainId: { expected: MAINNET_CHAIN_ID, failingChecks: negWrongChain, rejected: negWrongChain.join() === "chain_id" },
    };
    const receiverUsdc = await pub.readContract({ address: MAINNET_USDC, abi: usdcAbi, functionName: "balanceOf", args: [receiver] });
    st.step(proof.ok ? "done" : "failed", r.blockNumber, proof.ok ? "proof checks pass" : "proof checks failed");

    const out = {
      schema: DRYRUN_SCHEMA,
      author: AUTHOR,
      label: "dry run on a local anvil mainnet fork, chain id overridden to 31337; not mainnet, not devnet; nothing broadcast",
      fork: { url: "redacted", block: forkHead.number!, blockHash: forkHead.hash!, localChainId: LOCAL_CHAIN_ID },
      safety: { readOnlyGuardRefusedSend: guardRefusedSend, writesOnlyTo: "127.0.0.1 anvil, chain id 31337" },
      addresses: { delegate, entry, stealth, receiver, sponsor: sponsorAcct.address, token: MAINNET_USDC },
      amounts: { received: amount, fee, receiverUsdc },
      preflight: withDigest(pre),
      proof,
      negatives,
      statusLine: st.lines,
      ok: guardRefusedSend && pre.ready && proof.ok && receiverUsdc === amount - fee && negatives.wrongPin.rejected && negatives.wrongExpectedChainId.rejected,
    };
    return withDigest(out) as DryRun;
  } finally {
    anvil.kill();
  }
}

const addr = (v?: string): Address | undefined => (v ? getAddress(v) : undefined);
const emit = (v: unknown) => {
  const s = canonicalJson(v);
  if (process.env.OUT) writeFileSync(process.env.OUT, s);
  process.stdout.write(s);
};

async function main() {
  const cmd = process.argv[2];
  if (cmd === "preflight") {
    const url = process.env.MAINNET_RPC;
    if (!url) throw new Error("set MAINNET_RPC (read only)");
    const c = createPublicClient({ transport: readOnlyTransport(url) });
    const st = statusLine(process.env.STEALTH ?? "unset");
    const pre = withDigest(
      await mainnetPreflight(
        c,
        { chainId: MAINNET_CHAIN_ID, token: addr(process.env.TOKEN) ?? MAINNET_USDC, delegate: addr(process.env.DELEGATE), entry: addr(process.env.ENTRY), stealth: addr(process.env.STEALTH), sponsor: addr(process.env.SPONSOR) },
        "mainnet read-only preflight",
      ),
    );
    st.step("seen", pre.block.number, pre.ready ? "preflight ready" : `preflight not ready (${pre.pending.length} pending, ${pre.checks.filter((x) => !x.ok).length} failing)`);
    emit(pre);
    // Preflight exits 0 when nothing fails; pending inputs are not failures.
    process.exit(pre.checks.every((x) => x.ok) ? 0 : 1);
  } else if (cmd === "dryrun") {
    const forkUrl = process.env.FORK_URL;
    if (!forkUrl) throw new Error("set FORK_URL to a mainnet RPC (read only; anvil forks from it)");
    const d = await runDryRun({ port: Number(process.env.PORT ?? 9300 + Math.floor(Math.random() * 300)), forkUrl, forkBlock: process.env.FORK_BLOCK });
    emit(d);
    process.exit(d.ok ? 0 : 1);
  } else if (cmd === "prove") {
    const url = process.env.MAINNET_RPC;
    const txHash = process.env.TX_HASH as Hex | undefined;
    const entry = addr(process.env.ENTRY);
    if (!url || !txHash || !entry) throw new Error("set MAINNET_RPC, TX_HASH and ENTRY");
    const c = createPublicClient({ transport: readOnlyTransport(url) });
    const st = statusLine(txHash);
    st.step("submitted", 0, "tx hash given");
    const proof = withDigest(await buildSweepProof(c, { txHash, entry, expectedChainId: Number(process.env.CHAIN_ID ?? MAINNET_CHAIN_ID), label: "on-chain mainnet" }));
    st.step("included", proof.block.number, `block ${proof.block.number} status ${proof.receipt.status}`);
    st.step(proof.ok ? "done" : "failed", proof.block.number, proof.ok ? "proof checks pass" : `failing: ${proof.checks.filter((x) => !x.ok).map((x) => x.name).join(",")}`);
    emit(proof);
    process.exit(proof.ok ? 0 : 1);
  } else {
    process.stderr.write("usage: mainnet-sweep-proof.ts preflight | dryrun | prove   (see header for env vars)\n");
    process.exit(2);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
