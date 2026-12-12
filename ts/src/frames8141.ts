/**
 * EXPERIMENTAL local model of an EIP-8141 frame transaction that sponsors a stealth sweep.
 * Nothing here touches a network. It models two open EIP PRs against EIP-8141 (Draft):
 *
 * - ethereum/EIPs PR 12907 (chfast, open): approval scope flags are valid only on VERIFY frames. A paymaster that
 *   collects its fee and approves payment in the same (state-changing) frame becomes invalid. The sponsor therefore
 *   approves in a static VERIFY frame and is paid by a later SENDER frame (EIP-8141 Example 3).
 * - ethereum/EIPs PR 12882 (soispoke, open): the transaction hash no longer covers proof bytes. Every proof frame is
 *   elided to `key || msg || uint32be(len(proof))` with ELIDED_FLAG (0x40) set; txHash = keccak(0x06 || rlp(elided)),
 *   sigHash = keccak(0x06 || 0x00 || rlp(elided)). Checked against the PR's own vectors (test/vectors).
 *
 * The VERIFY frame of the sponsor is modelled as a pure function of the transaction (what FRAMEDATALOAD / FRAMEPARAM
 * / HASCLAIM can see): it never writes state, which is what PR 12907 relies on.
 */
import { concatHex, decodeFunctionData, encodeFunctionData, fromRlp, getAddress, keccak256, toRlp, type Address, type Hex } from "viem";

export const FRAME_TX_TYPE = 0x06;
export const MODE = { DEFAULT: 0, VERIFY: 1, SENDER: 2, PROOF: 3 } as const;
export type Mode = (typeof MODE)[keyof typeof MODE];
export const APPROVE_PAYMENT = 0x1;
export const APPROVE_EXECUTION = 0x2;
export const APPROVE_EXECUTION_AND_PAYMENT = 0x3;
export const APPROVE_SCOPE_MASK = 0x3;
export const ATOMIC_BATCH_FLAG = 0x4;
/** PR 12882: marks an elided proof in hash preimages only; invalid in a transaction. */
export const ELIDED_FLAG = 0x40;
/** Provisional devnet address of SECP256K1_VERIFIER in EIP-8141. */
export const SECP256K1_VERIFIER: Address = "0x00000000000000000000000000000000000081A1";

export type Frame = {
  mode: Mode;
  flags: number;
  /** null = tx.sender */
  target: Address | null;
  limits: { execution: bigint; state: bigint };
  value: bigint;
  data: Hex;
};

export type Rules = "master" | "pr12907";

export class FrameTxInvalid extends Error {
  constructor(readonly rule: string, message: string) {
    super(message);
    this.name = "FrameTxInvalid";
  }
}

/** Static validity of the frame list (EIP-8141 Constraints), with or without the PR 12907 VERIFY-only rule. */
export function checkFramesStatic(sender: Address, frames: Frame[], rules: Rules): void {
  if (frames.length === 0 || frames.length > 64) throw new FrameTxInvalid("frames", "1..64 frames");
  frames.forEach((f, i) => {
    if (f.mode === MODE.PROOF) {
      if (i > 0 && frames[i - 1]!.mode !== MODE.PROOF) throw new FrameTxInvalid("proof-first", `proof frame ${i} after a non-proof frame`);
      if (f.flags !== 0) throw new FrameTxInvalid("proof-flags", `proof frame ${i} has flags`);
      return;
    }
    if (f.flags & ~(APPROVE_SCOPE_MASK | ATOMIC_BATCH_FLAG)) throw new FrameTxInvalid("reserved-flag", `frame ${i} sets a reserved flag`);
    if (f.mode !== MODE.SENDER && f.value !== 0n) throw new FrameTxInvalid("value", `frame ${i} carries value outside SENDER`);
    if (f.flags & APPROVE_EXECUTION && !(f.target === null || f.target.toLowerCase() === sender.toLowerCase())) {
      throw new FrameTxInvalid("approve-execution-target", `frame ${i} approves execution for another target`);
    }
    if (rules === "pr12907" && f.flags & APPROVE_SCOPE_MASK && f.mode !== MODE.VERIFY) {
      throw new FrameTxInvalid("approve-only-verify", `frame ${i}: approval scope is valid only on VERIFY frames (PR 12907)`);
    }
    if (f.flags & ATOMIC_BATCH_FLAG) {
      if (f.mode === MODE.VERIFY || i + 1 >= frames.length || frames[i + 1]!.mode === MODE.VERIFY) {
        throw new FrameTxInvalid("atomic-batch", `frame ${i}: bad atomic batch`);
      }
    }
    const inBatch = f.flags & ATOMIC_BATCH_FLAG || (i > 0 && frames[i - 1]!.flags & ATOMIC_BATCH_FLAG);
    if (inBatch && f.flags & APPROVE_SCOPE_MASK) throw new FrameTxInvalid("approve-in-batch", `frame ${i} approves inside a batch`);
  });
}

// ------------------------------------------------------------------ the sponsor (paymaster) model

const erc20 = [
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

export type SponsorPolicy = {
  sponsor: Address;
  feeToken: Address;
  /** Minimum fee in feeToken units for this sweep (the quote). */
  minFee: bigint;
};

export type SponsorDecision = { approve: false; reason: string } | { approve: true; scope: typeof APPROVE_PAYMENT; feeFrame: number };

/**
 * What the sponsor's VERIFY frame decides, as a pure function of the frame list (no state read or write):
 * the frame right after the sponsor's VERIFY frames must be a SENDER frame that transfers at least `minFee`
 * of `feeToken` to the sponsor, outside any atomic batch (a batch failure must not roll the fee back), and the
 * sender's own approval must come first. It approves payment only; execution is the sender's VERIFY frame.
 */
export function sponsorVerify(frames: Frame[], verifyIndex: number, policy: SponsorPolicy): SponsorDecision {
  const v = frames[verifyIndex];
  if (!v || v.mode !== MODE.VERIFY || v.target?.toLowerCase() !== policy.sponsor.toLowerCase()) return { approve: false, reason: "not the sponsor VERIFY frame" };
  if ((v.flags & APPROVE_SCOPE_MASK) !== APPROVE_PAYMENT) return { approve: false, reason: "sponsor frame must carry exactly APPROVE_PAYMENT" };
  const execApproved = frames.slice(0, verifyIndex).some((f) => f.mode === MODE.VERIFY && f.flags & APPROVE_EXECUTION);
  if (!execApproved) return { approve: false, reason: "sender has not approved execution before the sponsor" };
  let j = verifyIndex + 1;
  while (j < frames.length && frames[j]!.mode === MODE.VERIFY) j++;
  const fee = frames[j];
  if (!fee || fee.mode !== MODE.SENDER || fee.target?.toLowerCase() !== policy.feeToken.toLowerCase()) return { approve: false, reason: "next frame is not a SENDER fee transfer" };
  if (fee.flags & ATOMIC_BATCH_FLAG || (j > 0 && frames[j - 1]!.flags & ATOMIC_BATCH_FLAG)) return { approve: false, reason: "fee frame inside an atomic batch" };
  try {
    const { functionName, args } = decodeFunctionData({ abi: erc20, data: fee.data });
    if (functionName !== "transfer") return { approve: false, reason: "not transfer" };
    const [to, amount] = args;
    if (getAddress(to) !== getAddress(policy.sponsor)) return { approve: false, reason: "fee goes elsewhere" };
    if (amount < policy.minFee) return { approve: false, reason: "fee below quote" };
  } catch {
    return { approve: false, reason: "fee calldata does not decode" };
  }
  return { approve: true, scope: APPROVE_PAYMENT, feeFrame: j };
}

export type SweepSponsorInput = {
  sender: Address;
  /** 65-byte secp256k1 signature over the sig hash: claim key = left-padded sender, msg = 0 (canonical). */
  senderSignatureProof?: Hex;
  sponsor: Address;
  sponsorData?: Hex;
  feeToken: Address;
  fee: bigint;
  sweepTarget: Address;
  sweepData: Hex;
  gas?: bigint;
};

const lim = (g: bigint) => ({ execution: g, state: 0n });

/**
 * Split layout (valid under master and under PR 12907), EIP-8141 Example 3 shape:
 * 0 PROOF  secp256k1 claim of the sender
 * 1 VERIFY sender   APPROVE_EXECUTION
 * 2 VERIFY sponsor  APPROVE_PAYMENT  (static check of frame 3, see sponsorVerify)
 * 3 SENDER feeToken.transfer(sponsor, fee)
 * 4 SENDER sweep
 */
export function buildSplitSweepFrames(i: SweepSponsorInput): Frame[] {
  const g = i.gas ?? 100_000n;
  const claim = concatHex([`0x${i.sender.slice(2).toLowerCase().padStart(64, "0")}`, `0x${"00".repeat(32)}`, i.senderSignatureProof ?? `0x${"00".repeat(65)}`]);
  return [
    { mode: MODE.PROOF, flags: 0, target: SECP256K1_VERIFIER, limits: lim(0n), value: 0n, data: claim },
    { mode: MODE.VERIFY, flags: APPROVE_EXECUTION, target: null, limits: lim(g), value: 0n, data: "0x" },
    { mode: MODE.VERIFY, flags: APPROVE_PAYMENT, target: i.sponsor, limits: lim(g), value: 0n, data: i.sponsorData ?? "0x" },
    { mode: MODE.SENDER, flags: 0, target: i.feeToken, limits: lim(g), value: 0n, data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [i.sponsor, i.fee] }) },
    { mode: MODE.SENDER, flags: 0, target: i.sweepTarget, limits: lim(g), value: 0n, data: i.sweepData },
  ];
}

/**
 * Combined layout (the ERC-4337 SweepPaymaster habit): the sponsor pulls its fee and approves payment in one
 * state-changing DEFAULT frame. Valid on EIP-8141 master, invalid under PR 12907.
 */
export function buildCombinedSweepFrames(i: SweepSponsorInput): Frame[] {
  const s = buildSplitSweepFrames(i);
  return [s[0]!, s[1]!, { mode: MODE.DEFAULT, flags: APPROVE_PAYMENT, target: i.sponsor, limits: lim(i.gas ?? 100_000n), value: 0n, data: i.sponsorData ?? "0x" }, s[4]!];
}

/**
 * Model of the approval context through the validation prefix: VERIFY frames may only APPROVE (static), the
 * sender approves execution first, the sponsor approves payment once. Returns the index of the frame that set
 * `payer` (end of the validation prefix).
 */
export function runApprovals(sender: Address, frames: Frame[], rules: Rules, policy: SponsorPolicy): { payerFrame: number; payer: Address } {
  checkFramesStatic(sender, frames, rules);
  let senderApproved = false;
  for (let k = 0; k < frames.length; k++) {
    const f = frames[k]!;
    if (f.mode === MODE.PROOF) continue;
    const scope = f.flags & APPROVE_SCOPE_MASK;
    if (!scope) continue;
    if (scope & APPROVE_EXECUTION) {
      if (senderApproved) throw new FrameTxInvalid("double-approve", "execution approved twice");
      senderApproved = true;
      if (scope === APPROVE_EXECUTION_AND_PAYMENT) return { payerFrame: k, payer: sender };
      continue;
    }
    // APPROVE_PAYMENT by the sponsor
    if (!senderApproved) throw new FrameTxInvalid("payment-before-execution", "APPROVE_PAYMENT reverts while sender_approved is false");
    if (f.mode === MODE.VERIFY) {
      const d = sponsorVerify(frames, k, policy);
      if (!d.approve) throw new FrameTxInvalid("sponsor-refused", d.reason);
    }
    return { payerFrame: k, payer: f.target ?? sender };
  }
  throw new FrameTxInvalid("no-payer", "no frame sets payer");
}

// ------------------------------------------------------------------ PR 12882 hashes

type RlpFrame = [Hex, Hex, Hex, [Hex, Hex], Hex, Hex];

const num = (h: Hex): number => (h === "0x" ? 0 : Number.parseInt(h.slice(2), 16));
const numHex = (n: number): Hex => {
  if (n === 0) return "0x";
  const h = n.toString(16);
  return `0x${h.length % 2 ? "0" : ""}${h}` as Hex;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function splitRaw(raw: Hex): { fields: any[]; framesAt: number } {
  if (!raw.startsWith("0x06")) throw new FrameTxInvalid("type", "not a 0x06 frame transaction");
  const fields = fromRlp(`0x${raw.slice(4)}` as Hex) as any[];
  const framesAt = fields.findIndex((x) => Array.isArray(x) && x.length > 0 && Array.isArray(x[0]) && x[0].length === 6);
  if (framesAt < 0) throw new FrameTxInvalid("frames", "frame list not found");
  return { fields, framesAt };
}

/** PR 12882 `elide`: proof data -> key || msg || uint32be(len(proof)), ELIDED_FLAG set. Already elided frames unchanged. */
export function elideFrame(fr: RlpFrame): RlpFrame {
  const [mode, flags, target, limits, value, data] = fr;
  if (num(mode) !== MODE.PROOF || num(flags) & ELIDED_FLAG) return fr;
  const bytes = (data.length - 2) / 2;
  const n = bytes - 64;
  if (n < 0 || n >= 2 ** 32) throw new FrameTxInvalid("proof-length", "proof data shorter than 64 bytes");
  const elided = concatHex([`0x${data.slice(2, 2 + 128)}` as Hex, `0x${n.toString(16).padStart(8, "0")}` as Hex]);
  return [mode, numHex(num(flags) | ELIDED_FLAG), target, limits, value, elided];
}

export type FrameTxHashes = { signingPreimage: Hex; sigHash: Hex; txHash: Hex; payloadHash: Hex };

/** Hashes of a raw 0x06 transaction under PR 12882. Throws if a proof frame of the raw tx already has ELIDED_FLAG unless `projection`. */
export function frameTxHashes(raw: Hex, opts: { projection?: boolean } = {}): FrameTxHashes {
  const { fields, framesAt } = splitRaw(raw);
  const frames = fields[framesAt] as RlpFrame[];
  if (!opts.projection && frames.some((f) => num(f[0]) === MODE.PROOF && num(f[1]) & ELIDED_FLAG)) {
    throw new FrameTxInvalid("elided-flag", "ELIDED_FLAG is valid with no mode: the transaction is invalid");
  }
  const elidedFields = [...fields];
  elidedFields[framesAt] = frames.map(elideFrame);
  const body = toRlp(elidedFields as any);
  const signingPreimage = concatHex(["0x0600", body]);
  return {
    signingPreimage,
    sigHash: keccak256(signingPreimage),
    txHash: keccak256(concatHex(["0x06", body])),
    payloadHash: keccak256(raw),
  };
}

export type FrameTx = {
  chainId: bigint;
  nonce: bigint;
  sender: Address;
  frames: Frame[];
  maxFee: bigint;
  maxPriorityFee: bigint;
};

const big = (n: bigint): Hex => (n === 0n ? "0x" : (`0x${n.toString(16).length % 2 ? "0" : ""}${n.toString(16)}` as Hex));

/** `0x06 || rlp([chain_id, nonce_keys, nonce, sender, frames, fees, blob_versioned_hashes])`, no nonce keys, no blobs. */
export function encodeFrameTx(tx: FrameTx): Hex {
  const frames = tx.frames.map((f) => [
    big(BigInt(f.mode)),
    big(BigInt(f.flags)),
    f.target === null ? "0x" : (f.target.toLowerCase() as Hex),
    [big(f.limits.execution), big(f.limits.state)],
    big(f.value),
    f.data,
  ]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const body = toRlp([big(tx.chainId), [], big(tx.nonce), tx.sender.toLowerCase() as Hex, frames, [big(tx.maxFee), big(tx.maxPriorityFee)], []] as any);
  return concatHex(["0x06", body]);
}
