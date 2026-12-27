/**
 * EXPERIMENTAL event-driven sweep watcher for the local anvil demo (task D-81).
 *
 * One WebSocket, one `eth_subscribe("newHeads")`. No setInterval, no polling filters, no block-number loop:
 * every read happens because a new head arrived. For each head the watcher fetches the ERC-5564 Announcement
 * logs of that block by `blockHash`, keeps the ones that belong to the receiver (view key), derives the one-time
 * key (spend key), reads the token balance of the one-time address at that block, and immediately submits a
 * sponsored EIP-8141 frame transaction (split layout of `frames8141.ts`, valid under EIPs PR 12907) that pays
 * the sponsor its fee and sweeps the rest to the receiver.
 *
 * Limit: anvil does not implement EIP-8141, so the 0x06 transaction is submitted to a `FrameSubmitter`. The
 * default one, `LocalFrameSink`, decodes it, checks the static rules and the sponsor's VERIFY decision with the
 * model in `frames8141.ts`, and checks that the PROOF frame recovers to the one-time address over the PR 12882
 * sigHash. Nothing is executed on chain and nothing leaves localhost.
 */
import { concatHex, decodeEventLog, encodeFunctionData, fromRlp, getAddress, hexToBigInt, recoverAddress, toEventSelector, type Address, type Hex } from "viem";
import { sign } from "viem/accounts";
import { announcementEvent } from "./receive.js";
import { checkAnnouncement, stealthAddressFrom, stealthPrivateKey, type StealthKeys } from "./stealth.js";
import {
  buildSplitSweepFrames,
  encodeFrameTx,
  frameTxHashes,
  FrameTxInvalid,
  MODE,
  runApprovals,
  type Frame,
  type FrameTx,
  type FrameTxHashes,
  type Mode,
  type SponsorPolicy,
} from "./frames8141.js";
import type { FlowStatus } from "./flowStatus.js";

// ------------------------------------------------------------------ minimal WebSocket JSON-RPC

export type Head = { number: bigint; hash: Hex };

/**
 * JSON-RPC over one WebSocket (Node 22 global WebSocket). Records every method sent, so a test can prove that
 * nothing polls: the only subscription is `newHeads`, the other calls are one-shot reads made inside a head event.
 */
export class WsRpc {
  readonly methods: string[] = [];
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private subs = new Map<string, (result: unknown) => void>();

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
        method?: string;
        params?: { subscription: string; result: unknown };
      };
      if (msg.method === "eth_subscription" && msg.params) {
        this.subs.get(msg.params.subscription)?.(msg.params.result);
        return;
      }
      if (msg.id === undefined) return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    });
    ws.addEventListener("close", () => {
      for (const p of this.pending.values()) p.reject(new Error("websocket closed"));
      this.pending.clear();
    });
  }

  static connect(url: string): Promise<WsRpc> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => resolve(new WsRpc(ws)), { once: true });
      ws.addEventListener("error", () => reject(new Error(`websocket error: ${url}`)), { once: true });
    });
  }

  request<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    this.methods.push(method);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  async subscribeNewHeads(onHead: (h: Head) => void): Promise<() => Promise<void>> {
    const id = await this.request<string>("eth_subscribe", ["newHeads"]);
    this.subs.set(id, (r) => {
      const h = r as { number: Hex; hash: Hex };
      onHead({ number: hexToBigInt(h.number), hash: h.hash });
    });
    return async () => {
      this.subs.delete(id);
      await this.request("eth_unsubscribe", [id]).catch(() => undefined);
    };
  }

  close(): void {
    this.ws.close();
  }
}

// ------------------------------------------------------------------ the sponsored sweep frame tx

const erc20 = [
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

export type SweepPlanInput = {
  chainId: bigint;
  nonce: bigint;
  stealthAddress: Address;
  stealthKey: Hex;
  token: Address;
  balance: bigint;
  receiver: Address;
  sponsor: Address;
  fee: bigint;
  maxFee?: bigint;
  maxPriorityFee?: bigint;
};

export type SweepPlan = { tx: FrameTx; raw: Hex; hashes: FrameTxHashes; amount: bigint };

export class SweepSkipped extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "SweepSkipped";
  }
}

/** PROOF frame payload: v || r || s (65 bytes), as in docs/EIP-8141-sweep-sponsor.md. */
const proofOf = (s: { r: Hex; s: Hex; yParity: number }): Hex => concatHex([`0x${(27 + s.yParity).toString(16)}`, s.r, s.s]);

/**
 * Build and sign the split sponsored sweep: PROOF (secp256k1 claim of the one-time address), VERIFY sender
 * APPROVE_EXECUTION, VERIFY sponsor APPROVE_PAYMENT, SENDER token.transfer(sponsor, fee), SENDER
 * token.transfer(receiver, balance - fee). The signature is over the PR 12882 sigHash, which commits to the proof
 * length (65) but not the proof bytes, so it is computed on a zero proof of the same length.
 */
export async function planSponsoredSweep(i: SweepPlanInput): Promise<SweepPlan> {
  if (i.balance <= i.fee) throw new SweepSkipped(`balance ${i.balance} does not cover fee ${i.fee}`);
  const amount = i.balance - i.fee;
  const frameInput = {
    sender: i.stealthAddress,
    sponsor: i.sponsor,
    feeToken: i.token,
    fee: i.fee,
    sweepTarget: i.token,
    sweepData: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [i.receiver, amount] }),
  };
  const base = { chainId: i.chainId, nonce: i.nonce, sender: i.stealthAddress, maxFee: i.maxFee ?? 2_000_000_000n, maxPriorityFee: i.maxPriorityFee ?? 1_000_000_000n };
  const unsigned: FrameTx = { ...base, frames: buildSplitSweepFrames(frameInput) };
  const { sigHash } = frameTxHashes(encodeFrameTx(unsigned));
  const sig = await sign({ hash: sigHash, privateKey: i.stealthKey });
  const tx: FrameTx = { ...base, frames: buildSplitSweepFrames({ ...frameInput, senderSignatureProof: proofOf({ r: sig.r, s: sig.s, yParity: sig.yParity! }) }) };
  const raw = encodeFrameTx(tx);
  const hashes = frameTxHashes(raw);
  if (hashes.sigHash !== sigHash) throw new Error("sigHash changed after inserting the proof");
  return { tx, raw, hashes, amount };
}

// ------------------------------------------------------------------ local submit target (model, not a node)

const n = (h: Hex): bigint => (h === "0x" ? 0n : hexToBigInt(h));

/** Inverse of `encodeFrameTx` for the fields it writes (no nonce keys, no blobs). */
export function decodeFrameTx(raw: Hex): FrameTx {
  if (!raw.startsWith("0x06")) throw new FrameTxInvalid("type", "not a 0x06 frame transaction");
  const f = fromRlp(`0x${raw.slice(4)}` as Hex) as unknown as [Hex, Hex[], Hex, Hex, [Hex, Hex, Hex, [Hex, Hex], Hex, Hex][], [Hex, Hex], Hex[]];
  return {
    chainId: n(f[0]),
    nonce: n(f[2]),
    sender: getAddress(f[3]),
    maxFee: n(f[5][0]),
    maxPriorityFee: n(f[5][1]),
    frames: f[4].map(
      ([mode, flags, target, [ex, st], value, data]): Frame => ({
        mode: Number(n(mode)) as Mode,
        flags: Number(n(flags)),
        target: target === "0x" ? null : getAddress(target),
        limits: { execution: n(ex), state: n(st) },
        value: n(value),
        data,
      }),
    ),
  };
}

export type FrameSubmitter = (raw: Hex) => Promise<{ txHash: Hex }>;

export type Accepted = { txHash: Hex; tx: FrameTx; raw: Hex; payerFrame: number };

/**
 * In-process stand-in for a frame-tx mempool. Rejects anything the model rejects: wrong chain, static rules or
 * sponsor refusal under PR 12907, a proof that does not recover to tx.sender, or a duplicate txHash.
 */
export class LocalFrameSink {
  readonly accepted: Accepted[] = [];
  constructor(private readonly chainId: bigint, private readonly policy: SponsorPolicy) {}

  submit: FrameSubmitter = async (raw) => {
    const tx = decodeFrameTx(raw);
    if (tx.chainId !== this.chainId) throw new FrameTxInvalid("chain", `chain ${tx.chainId} != ${this.chainId}`);
    const { txHash, sigHash } = frameTxHashes(raw);
    if (this.accepted.some((a) => a.txHash === txHash)) throw new FrameTxInvalid("duplicate", `already have ${txHash}`);
    const { payerFrame } = runApprovals(tx.sender, tx.frames, "pr12907", this.policy);
    const proof = tx.frames[0];
    if (!proof || proof.mode !== MODE.PROOF) throw new FrameTxInvalid("proof", "frame 0 is not a PROOF frame");
    const body = proof.data.slice(2);
    if (body.length !== (64 + 65) * 2) throw new FrameTxInvalid("proof", "expected a 65-byte secp256k1 proof");
    if (getAddress(`0x${body.slice(24, 64)}`) !== tx.sender) throw new FrameTxInvalid("proof", "claim key is not tx.sender");
    const vrs = body.slice(128);
    const signature = `0x${vrs.slice(2)}${vrs.slice(0, 2)}` as Hex; // r || s || v
    const signer = await recoverAddress({ hash: sigHash, signature });
    if (signer !== tx.sender) throw new FrameTxInvalid("proof", `proof recovers to ${signer}, not ${tx.sender}`);
    this.accepted.push({ txHash, tx, raw, payerFrame });
    return { txHash };
  };
}

// ------------------------------------------------------------------ the watcher

export type WatchEvent =
  | { kind: "head"; head: Head; announcements: number }
  | { kind: "match"; head: Head; stealthAddress: Address }
  | { kind: "submitted"; head: Head; stealthAddress: Address; txHash: Hex; amount: bigint; fee: bigint }
  | { kind: "skipped"; head: Head; stealthAddress: Address; reason: string }
  | { kind: "error"; head: Head; error: string };

export type WatcherConfig = {
  rpc: Pick<WsRpc, "request" | "subscribeNewHeads">;
  keys: Pick<StealthKeys, "pView" | "PSpend" | "pSpend">;
  announcer: Address;
  token: Address;
  receiver: Address;
  sponsor: Address;
  fee: bigint;
  submit: FrameSubmitter;
  onEvent?: (e: WatchEvent) => void;
  /** Optional forward-only status line (D-105). Block numbers are its clock; each head runs its stuck check. */
  status?: FlowStatus;
};

export type Watcher = { stop: () => Promise<void>; idle: () => Promise<void> };

const ANNOUNCEMENT_TOPIC = toEventSelector(announcementEvent);
const SCHEME_1 = `0x${"1".padStart(64, "0")}` as Hex;

/**
 * Subscribe to newHeads and sweep every matching announcement in the head that carries it. Heads are processed
 * in arrival order on one promise chain; a one-time address is swept at most once per watcher.
 */
export async function startSweepWatcher(c: WatcherConfig): Promise<Watcher> {
  const emit = c.onEvent ?? (() => undefined);
  const seen = new Set<string>();
  let chainId: bigint | undefined;
  let chain: Promise<void> = Promise.resolve();

  const onHead = async (head: Head) => {
    chainId ??= hexToBigInt(await c.rpc.request<Hex>("eth_chainId"));
    const logs = await c.rpc.request<{ topics: Hex[]; data: Hex }[]>("eth_getLogs", [
      { blockHash: head.hash, address: c.announcer, topics: [ANNOUNCEMENT_TOPIC, SCHEME_1] },
    ]);
    emit({ kind: "head", head, announcements: logs.length });
    const at = Number(head.number);
    c.status?.onTick(at);
    for (const l of logs) {
      const { args } = decodeEventLog({ abi: [announcementEvent], topics: l.topics as [Hex, ...Hex[]], data: l.data });
      const viewTag = args.metadata.length >= 4 ? parseInt(args.metadata.slice(2, 4), 16) : undefined;
      const r = checkAnnouncement(c.keys, { stealthAddress: args.stealthAddress, ephemeralPublicKey: args.ephemeralPubKey, viewTag });
      if (!r.match) continue;
      const stealthAddress = getAddress(args.stealthAddress);
      if (seen.has(stealthAddress)) continue;
      seen.add(stealthAddress);
      emit({ kind: "match", head, stealthAddress });
      c.status?.advance("sweep", stealthAddress, "seen", at);
      const stealthKey = stealthPrivateKey(c.keys.pSpend, r.sharedHash!);
      if (getAddress(stealthAddressFrom(c.keys.PSpend, r.sharedHash!)) !== stealthAddress) throw new Error("derived address mismatch");
      const atBlock = { blockHash: head.hash };
      const [balHex, nonceHex] = await Promise.all([
        c.rpc.request<Hex>("eth_call", [{ to: c.token, data: encodeFunctionData({ abi: erc20, functionName: "balanceOf", args: [stealthAddress] }) }, atBlock]),
        c.rpc.request<Hex>("eth_getTransactionCount", [stealthAddress, atBlock]),
      ]);
      try {
        const plan = await planSponsoredSweep({
          chainId,
          nonce: hexToBigInt(nonceHex),
          stealthAddress,
          stealthKey,
          token: c.token,
          balance: n(balHex),
          receiver: c.receiver,
          sponsor: c.sponsor,
          fee: c.fee,
        });
        c.status?.onRequest("sweep", stealthAddress, at);
        const { txHash } = await c.submit(plan.raw);
        c.status?.advance("sweep", stealthAddress, "submitted", at, txHash);
        emit({ kind: "submitted", head, stealthAddress, txHash, amount: plan.amount, fee: c.fee });
      } catch (e) {
        if (e instanceof SweepSkipped || e instanceof FrameTxInvalid) {
          c.status?.advance("sweep", stealthAddress, "failed", at, e.message);
          emit({ kind: "skipped", head, stealthAddress, reason: e.message });
        }
        else throw e;
      }
    }
  };

  const unsubscribe = await c.rpc.subscribeNewHeads((head) => {
    chain = chain.then(() => onHead(head)).catch((e: unknown) => emit({ kind: "error", head, error: e instanceof Error ? e.message : String(e) }));
  });
  return {
    stop: async () => {
      await unsubscribe();
      await chain;
    },
    idle: () => chain,
  };
}
