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

// ------------------------------------------------------------------ PR 12991: public mempool vs direct/private relayer

/**
 * EIP-8141 PR 12991 (lightclient, open): narrows public mempool propagation to self-paying senders.
 * Paymasters (including SweepPaymaster / split sponsor sweeps) and deploy frames remain consensus-valid
 * but MUST NOT be broadcast to the public mempool; they must take a direct/private relayer path.
 */
export const MAX_VERIFY_GAS = 100_000n;
export const MAX_VERIFY_STATE_GAS = 500_000n;
/** Provisional canonical expiry verifier address (configurable in options). */
export const DEFAULT_EXPIRY_VERIFIER: Address = "0x00000000000000000000000000000000000081A2";

export type SubmissionChannel = "public-mempool" | "private-relayer";

export type MempoolEligibility =
  | {
      eligible: true;
      route: "public-mempool";
      prefixFrames: number;
      prefixExecutionGas: bigint;
      prefixStateGas: bigint;
    }
  | {
      eligible: false;
      route: "private-relayer";
      reason:
        | "empty-frames"
        | "paymaster-outside-public-mempool"
        | "deploy-outside-public-mempool"
        | "missing-self-verify"
        | "verify-after-prefix"
        | "verify-execution-gas-exceeded"
        | "verify-state-gas-exceeded"
        | "invalid-prefix-flags";
      detail: string;
    };

export type MempoolCheckOptions = {
  expiryVerifier?: Address;
  maxVerifyGas?: bigint;
  maxVerifyStateGas?: bigint;
};

/**
 * Classifies whether a frame transaction is eligible for public mempool propagation under EIP-8141 PR 12991.
 * Public mempool admits ONLY:
 *   1. Zero or more PROOF frames
 *   2. Optionally one VERIFY frame targeting EXPIRY_VERIFIER with flags == 0
 *   3. One VERIFY frame targeting tx.sender (null or sender) with flags == APPROVE_EXECUTION_AND_PAYMENT (0x3)
 *   4. No VERIFY frames after the prefix
 *   5. Sum of limits.execution <= MAX_VERIFY_GAS (100_000) and limits.state <= MAX_VERIFY_STATE_GAS (500_000)
 *
 * Sponsored stealth sweeps (split VERIFY sender + VERIFY sponsor) are rejected from public mempool
 * with reason "paymaster-outside-public-mempool" and routed to "private-relayer".
 */
export function classifyPublicMempoolEligibility(
  sender: Address,
  frames: Frame[],
  opts: MempoolCheckOptions = {},
): MempoolEligibility {
  if (frames.length === 0) {
    return { eligible: false, route: "private-relayer", reason: "empty-frames", detail: "frame list is empty" };
  }
  const expiryVerifier = (opts.expiryVerifier ?? DEFAULT_EXPIRY_VERIFIER).toLowerCase();
  const maxExec = opts.maxVerifyGas ?? MAX_VERIFY_GAS;
  const maxState = opts.maxVerifyStateGas ?? MAX_VERIFY_STATE_GAS;

  let i = 0;
  let prefixExec = 0n;
  let prefixState = 0n;

  // 1. Zero or more PROOF frames
  while (i < frames.length && frames[i]!.mode === MODE.PROOF) {
    prefixExec += frames[i]!.limits.execution;
    prefixState += frames[i]!.limits.state;
    i++;
  }

  // 2. Optional single expiry verifier frame
  if (
    i < frames.length &&
    frames[i]!.mode === MODE.VERIFY &&
    frames[i]!.flags === 0 &&
    frames[i]!.target !== null &&
    frames[i]!.target!.toLowerCase() === expiryVerifier
  ) {
    prefixExec += frames[i]!.limits.execution;
    prefixState += frames[i]!.limits.state;
    i++;
  }

  const next = frames[i];
  if (!next) {
    return {
      eligible: false,
      route: "private-relayer",
      reason: "missing-self-verify",
      detail: "validation prefix lacks a self-paying VERIFY frame",
    };
  }

  // Deploy frame (DEFAULT) before self_verify is outside public mempool under PR 12991
  if (next.mode === MODE.DEFAULT) {
    return {
      eligible: false,
      route: "private-relayer",
      reason: "deploy-outside-public-mempool",
      detail: "deploy frames during validation are excluded from public mempool under EIP-8141 PR 12991",
    };
  }

  const isSenderTarget = next.target === null || next.target.toLowerCase() === sender.toLowerCase();

  // Separate sender APPROVE_EXECUTION followed by paymaster APPROVE_PAYMENT -> paymaster path
  if (next.mode === MODE.VERIFY && isSenderTarget && (next.flags & APPROVE_SCOPE_MASK) === APPROVE_EXECUTION) {
    return {
      eligible: false,
      route: "private-relayer",
      reason: "paymaster-outside-public-mempool",
      detail: "paymaster-sponsored sweeps (split APPROVE_EXECUTION + APPROVE_PAYMENT) are outside public mempool under PR 12991; submit via private relayer",
    };
  }

  if (next.mode !== MODE.VERIFY || !isSenderTarget) {
    return {
      eligible: false,
      route: "private-relayer",
      reason: "missing-self-verify",
      detail: "prefix must end with a VERIFY frame targeting tx.sender",
    };
  }

  if (next.flags !== APPROVE_EXECUTION_AND_PAYMENT) {
    return {
      eligible: false,
      route: "private-relayer",
      reason: "invalid-prefix-flags",
      detail: `self-verify frame must carry exact flags 0x3 (APPROVE_EXECUTION_AND_PAYMENT), got 0x${next.flags.toString(16)}`,
    };
  }

  prefixExec += next.limits.execution;
  prefixState += next.limits.state;
  const prefixEnd = i + 1;

  // No VERIFY frames allowed after validation prefix
  for (let k = prefixEnd; k < frames.length; k++) {
    if (frames[k]!.mode === MODE.VERIFY) {
      return {
        eligible: false,
        route: "private-relayer",
        reason: "verify-after-prefix",
        detail: `VERIFY frame at index ${k} follows validation prefix`,
      };
    }
  }

  if (prefixExec > maxExec) {
    return {
      eligible: false,
      route: "private-relayer",
      reason: "verify-execution-gas-exceeded",
      detail: `validation prefix execution gas ${prefixExec} exceeds MAX_VERIFY_GAS (${maxExec})`,
    };
  }
  if (prefixState > maxState) {
    return {
      eligible: false,
      route: "private-relayer",
      reason: "verify-state-gas-exceeded",
      detail: `validation prefix state gas ${prefixState} exceeds MAX_VERIFY_STATE_GAS (${maxState})`,
    };
  }

  return {
    eligible: true,
    route: "public-mempool",
    prefixFrames: prefixEnd,
    prefixExecutionGas: prefixExec,
    prefixStateGas: prefixState,
  };
}

export type PrivateSweepSubmissionPlan = {
  consensusValid: true;
  publicMempoolEligible: false;
  route: "private-relayer";
  payerFrame: number;
  payer: Address;
  feeFrame: number;
  prefixExecutionGas: bigint;
  prefixStateGas: bigint;
};

/**
 * Validates a sponsored stealth sweep frame transaction for direct/private relayer submission under
 * EIP-8141 PR 12907 + PR 12991:
 * - Rejects any attempt to dispatch through "public-mempool"
 * - Enforces PR 12907 static and approval rules (split VERIFY frames, sponsor quote, non-atomic fee)
 * - Confirms the sponsor is not tx.sender (otherwise it is self-paying, not sponsored)
 * - Checks prefix execution and state gas budgets against configurable relayer caps
 */
export function validatePrivateRelayerSweepSubmission(
  sender: Address,
  frames: Frame[],
  policy: SponsorPolicy,
  opts: {
    channel: SubmissionChannel;
    maxRelayerVerifyGas?: bigint;
    maxRelayerVerifyStateGas?: bigint;
  },
): PrivateSweepSubmissionPlan {
  if (opts.channel === "public-mempool") {
    throw new FrameTxInvalid(
      "public-mempool-forbidden",
      "sponsored stealth sweeps must not be submitted to the public mempool under EIP-8141 PR 12991; use private-relayer",
    );
  }
  const approval = runApprovals(sender, frames, "pr12907", policy);
  if (approval.payer.toLowerCase() !== policy.sponsor.toLowerCase()) {
    throw new FrameTxInvalid("unexpected-payer", `expected sponsor ${policy.sponsor} as payer, got ${approval.payer}`);
  }
  const sponsorDecision = sponsorVerify(frames, approval.payerFrame, policy);
  if (!sponsorDecision.approve) {
    throw new FrameTxInvalid("sponsor-refused", sponsorDecision.reason);
  }
  const eligibility = classifyPublicMempoolEligibility(sender, frames);
  if (eligibility.eligible) {
    throw new FrameTxInvalid("not-sponsored", "transaction is self-paying public-mempool eligible, not a sponsored sweep");
  }
  // Ensure no VERIFY frame appears after the payer frame
  for (let k = approval.payerFrame + 1; k < frames.length; k++) {
    if (frames[k]!.mode === MODE.VERIFY) {
      throw new FrameTxInvalid("verify-after-payer", `VERIFY frame at index ${k} after payer frame ${approval.payerFrame}`);
    }
  }
  let prefixExecutionGas = 0n;
  let prefixStateGas = 0n;
  for (let k = 0; k <= approval.payerFrame; k++) {
    prefixExecutionGas += frames[k]!.limits.execution;
    prefixStateGas += frames[k]!.limits.state;
  }
  const maxExec = opts.maxRelayerVerifyGas ?? 300_000n;
  const maxState = opts.maxRelayerVerifyStateGas ?? MAX_VERIFY_STATE_GAS;
  if (prefixExecutionGas > maxExec) {
    throw new FrameTxInvalid("relayer-verify-gas", `prefix execution gas ${prefixExecutionGas} exceeds relayer cap ${maxExec}`);
  }
  if (prefixStateGas > maxState) {
    throw new FrameTxInvalid("relayer-verify-state-gas", `prefix state gas ${prefixStateGas} exceeds relayer cap ${maxState}`);
  }
  return {
    consensusValid: true,
    publicMempoolEligible: false,
    route: "private-relayer",
    payerFrame: approval.payerFrame,
    payer: approval.payer,
    feeFrame: sponsorDecision.feeFrame,
    prefixExecutionGas,
    prefixStateGas,
  };
}
