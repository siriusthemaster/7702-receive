// Wallet-side guard before a one-time stealth EOA (or any EOA) signs an EIP-7702 authorization.
//
// Two forks change what a delegate must offer:
// - EIP-8151: ecrecover returns empty output for a 0xef0101 account that no longer vouches for its ECDSA key
//   (EIP-7851 retirement). A delegate whose only sweep authorization is "ecrecover(...) == address(this)"
//   would then lock the funds for good.
// - EIP-8141 / SETSELFDELEGATE review (EIPs PR 12880): refuse precompiles, frame-tx verifier addresses and
//   other non-delegates, decided from the address alone, before any state access.
//
// So the checks run in two stages: address-only first (no RPC, no gas), then code checks through an injected
// getCode. A delegate is accepted only if it also has a non-ECDSA authorization path: either it is on the
// caller's known-good allowlist, or its runtime code exposes the recovery entry points.
//
// Codehash pin (EIP-7851 as merged in EIPs PR 12853; RECOVER in EIPs PR 12903 checks the delegate's runtime code
// hash; glaux pins EXTCODEHASH(V) == SLH_VERIFIER_HASH): when the caller passes `pinnedCodeHashes`, the delegate's
// keccak256(runtime code) must be one of them. An unknown hash is refused even if every address check passes and
// even if the address is on nonEcdsaAllowlist: an address says where code is, a hash says which code it is.
import { getAddress, isAddress, keccak256, toFunctionSelector, type Address, type Hex } from "viem";

/** Highest address treated as a precompile. 0x01..0x11 today, 0x0100 is P256VERIFY (EIP-7951). */
export const PRECOMPILE_MAX = 0x0100n;

/** System contracts that hold code but must never be a delegate (EIP-4788, EIP-2935, EIP-7002, EIP-7251). */
export const SYSTEM_CONTRACTS: readonly Address[] = [
  "0x000F3df6D732807Ef1319fB7B8bB8522d0Beac02",
  "0x0000F90827F1C53a10cb7A02335B175320002935",
  "0x00000961Ef480Eb55e80D19ad83579A64c007002",
  "0x0000BBdDc7CE488642fb579F8B00f3a590007251",
];

/** Selectors of the non-ECDSA recovery path in the patched delegates of this repo. */
export const RECOVERY_SELECTORS = {
  recovery: "0xddceafa9", // recovery()
  // StealthSweepAccount: recoveryExit((address,address[],bool,address,bytes,address,address,uint256))
  recoveryExit: "0x071afc01",
  // StealthSweep7702: setRecovery(address,uint256,uint256,bytes)
  setRecovery7702: "0x8f22f341",
} as const;

/**
 * Reviewed runtime code hashes (keccak256 of the deployed runtime code, i.e. EXTCODEHASH).
 * StealthSweep7702: default-profile forge build (solc 0.8.28, optimizer 10000, prague) of
 * contracts/src/vendor/StealthSweep7702.sol; same value as EXPECTED_RUNTIME_CODEHASH in
 * contracts/src/vendor/StealthSweep7702CodeHash.sol. Update both together when the contract changes.
 */
export const PINNED_RUNTIME_CODEHASHES = {
  StealthSweep7702: "0xc25037f20c21e3972e02b7c55b429ce536dc9224390f1efd0ed393246ccffa31",
  /** Live Ethereum mainnet StealthSweep7702 runtime, measured 27 Dec 2026. Same executable bytes as the local build; only the CBOR metadata hash differs. */
  StealthSweep7702Mainnet: "0xbb67a3ebd3c17272e0a7a07a7edb19beac79032cfa114e0037137a51d7d95fad",
} as const satisfies Record<string, Hex>;

/**
 * Live Ethereum mainnet StealthSweep7702 deployment (chain id 1), observed read only on 27 Dec 2026
 * (eth_getCode / EXTCODEHASH over a public RPC, deploy tx status 1 in block 26722523).
 * observedRuntimeCodehash is NOT equal to PINNED_RUNTIME_CODEHASHES.StealthSweep7702: the executable
 * bytes are identical, only the 32 byte CBOR metadata (IPFS) hash at the tail differs.
 * strippedRuntimeCodehash is keccak256 of the runtime code without the last 53 metadata bytes and is
 * the same for the live code and a fresh local build. The live hash is also listed beside the local
 * build hash in PINNED_RUNTIME_CODEHASHES.StealthSweep7702Mainnet, so a caller that pins
 * Object.values(PINNED_RUNTIME_CODEHASHES) accepts the live runtime. The local build hash stays
 * PINNED_RUNTIME_CODEHASHES.StealthSweep7702, which the forge artifact and the Solidity pin match.
 * See docs/VERIFICATION.md.
 */
export const MAINNET_DEPLOYMENT = {
  chainId: 1,
  address: "0x006419CD2b8FD041eC5C0B77206bE43437b9E433",
  deployTx: "0x5b3564e1467389590c1932a4ebbfd8cd3c4a7293c2128db3477f88c3a0b3e095",
  observedRuntimeCodehash: "0xbb67a3ebd3c17272e0a7a07a7edb19beac79032cfa114e0037137a51d7d95fad",
  strippedRuntimeCodehash: "0x700b143b9717542549a22818086c4f516b109493bbb6e1ec066abc424c3dd463",
  metadataTailBytes: 53,
} as const;

/** keccak256 of runtime code, what EXTCODEHASH returns for an account with that code. */
export const runtimeCodeHash = (code: Hex): Hex => keccak256(code);

export type GuardReason =
  | "invalid-address"
  | "zero-address"
  | "precompile"
  | "system-contract"
  | "eip8141-verifier"
  | "denylisted"
  | "no-code"
  | "delegated-eoa"
  | "unpinned-codehash"
  | "ecdsa-only";

export class UnsafeDelegateError extends Error {
  constructor(public readonly delegate: string, public readonly reason: GuardReason) {
    super(`refusing EIP-7702 delegate ${delegate}: ${reason}`);
    this.name = "UnsafeDelegateError";
  }
}

export interface DelegateGuardOptions {
  /** Injected code reader, e.g. (a) => client.getCode({ address: a }). */
  getCode: (address: Address) => Promise<Hex | undefined | null>;
  /** Known EIP-8141 verifier addresses (frame-tx default verifiers etc.) for this chain. Default: DEFAULT_EIP8141_VERIFIERS (0x81a1, 0x81a3, 0x81a4). */
  eip8141Verifiers?: readonly string[];
  /** Any other addresses to refuse from the address alone. */
  denylist?: readonly string[];
  /** Highest precompile address to refuse (default PRECOMPILE_MAX). */
  precompileMax?: bigint;
  /** Delegates the caller already reviewed as having a non-ECDSA path. Still must have code. */
  nonEcdsaAllowlist?: readonly string[];
  /**
   * Reviewed runtime code hashes. When set (even to an empty list), keccak256(code) of the delegate must be in
   * it, otherwise "unpinned-codehash"; a pinned hash is accepted without the selector heuristic. Address-only
   * refusals (zero, precompiles up to 0x0100, system contracts, verifiers, denylist) still run first.
   */
  pinnedCodeHashes?: readonly string[];
  /** Custom capability check; default looks for the recovery selectors in the runtime code. */
  hasNonEcdsaPath?: (delegate: Address, code: Hex) => boolean | Promise<boolean>;
}

const lower = (xs: readonly string[] | undefined) => new Set((xs ?? []).map((x) => x.toLowerCase()));

/** Stage 1: decide from the address alone. Returns a reason, or null if the address may be a delegate. */
export function addressOnlyRefusal(delegate: string, opts: Omit<DelegateGuardOptions, "getCode"> = {}): GuardReason | null {
  if (!isAddress(delegate, { strict: false })) return "invalid-address";
  const a = delegate.toLowerCase();
  const n = BigInt(a);
  if (n === 0n) return "zero-address";
  if (n <= (opts.precompileMax ?? PRECOMPILE_MAX)) return "precompile";
  if (lower(SYSTEM_CONTRACTS).has(a)) return "system-contract";
  if (lower(opts.eip8141Verifiers ?? DEFAULT_EIP8141_VERIFIERS).has(a)) return "eip8141-verifier";
  if (lower(opts.denylist).has(a)) return "denylisted";
  return null;
}

/** Default capability check: PUSH4 <selector> for recovery() plus one recovery entry point in the code. */
export function codeHasRecoveryPath(code: Hex): boolean {
  const c = code.toLowerCase();
  const has = (sel: string) => c.includes("63" + sel.slice(2));
  return has(RECOVERY_SELECTORS.recovery) && (has(RECOVERY_SELECTORS.recoveryExit) || has(RECOVERY_SELECTORS.setRecovery7702));
}

/**
 * Throws UnsafeDelegateError unless `delegate` is safe to put in a 7702 authorization:
 * not zero, not a precompile / system contract / EIP-8141 verifier / denylisted (address only, no RPC),
 * has runtime code that is not itself a 7702 delegation, matches a pinned runtime code hash when
 * `pinnedCodeHashes` is given, and has a non-ECDSA authorization path.
 */
export async function assertSelfDelegateSafe(delegate: string, opts: DelegateGuardOptions): Promise<Address> {
  const why = addressOnlyRefusal(delegate, opts);
  if (why) throw new UnsafeDelegateError(delegate, why);
  const addr = getAddress(delegate);

  const code = (await opts.getCode(addr)) ?? "0x";
  if (code === "0x" || code.length <= 2) throw new UnsafeDelegateError(delegate, "no-code");
  if (code.toLowerCase().startsWith("0xef01")) throw new UnsafeDelegateError(delegate, "delegated-eoa");

  if (opts.pinnedCodeHashes) {
    if (!lower(opts.pinnedCodeHashes).has(runtimeCodeHash(code as Hex).toLowerCase())) {
      throw new UnsafeDelegateError(delegate, "unpinned-codehash");
    }
    return addr;
  }

  if (lower(opts.nonEcdsaAllowlist).has(addr.toLowerCase())) return addr;
  const ok = opts.hasNonEcdsaPath ? await opts.hasNonEcdsaPath(addr, code) : codeHasRecoveryPath(code);
  if (!ok) throw new UnsafeDelegateError(delegate, "ecdsa-only");
  return addr;
}

// ---------------------------------------------------------------- atomic delegate + sweep (EIPs PR 12884)
//
// EIP-7702 processes the authorization list before execution, so one transaction can install an 0xef0100
// delegation, sweep and run SETSELFDELEGATE. If its top-level call reverts, the sweep and the pending update
// roll back and the account keeps the initial 0xef0100 delegation. So a sweep counts as done only after a
// successful receipt, and the code at the stealth output is re-read in both cases. Anything that is not one of
// the two expected shapes fails closed: a later fork may let an ECDSA-disabled account hold regular code
// (EIP-8298 SETCODEFROM), and this check must not guess what such code means.

export type AtomicSweepReason =
  | "rollback-left-ef0101"
  | "rollback-wrong-delegate"
  | "missing-selfdelegate"
  | "wrong-selfdelegate"
  | "unpinned-codehash"
  | "unexpected-code";

export class AtomicSweepStateError extends Error {
  constructor(public readonly reason: AtomicSweepReason, public readonly code: string) {
    super(`atomic sweep state check failed: ${reason} (code ${code})`);
    this.name = "AtomicSweepStateError";
  }
}

export interface AtomicSweepCheck {
  /** Receipt status of the delegate+sweep transaction; null/undefined = no receipt yet. */
  receiptStatus: "success" | "reverted" | null | undefined;
  /** Code at the stealth output, re-read after the receipt (eth_getCode). */
  codeAtOutput: Hex | null | undefined;
  /** Delegate named in the transaction's EIP-7702 authorization (expected after a revert). */
  initialDelegate: string;
  /** Delegate passed to SETSELFDELEGATE (expected after success). */
  pinnedDelegate: string;
  /** Runtime code of pinnedDelegate, checked against pinnedCodeHashes when both are given. */
  delegateCode?: Hex;
  pinnedCodeHashes?: readonly string[];
}

export type AtomicSweepOutcome =
  | { swept: false; state: "pending" }
  | { swept: false; state: "rolled-back" }
  | { swept: true; state: "self-delegated" };

const indicator = (prefix: "0xef0100" | "0xef0101", delegate: string) =>
  (prefix + getAddress(delegate).slice(2)).toLowerCase();

/** Classifies a delegate+sweep+SETSELFDELEGATE transaction from its receipt and the code read back after it. */
export function checkAtomicSweepOutcome(c: AtomicSweepCheck): AtomicSweepOutcome {
  if (c.receiptStatus == null) return { swept: false, state: "pending" };
  const code = (c.codeAtOutput ?? "0x").toLowerCase();
  const is23 = code.length === 2 + 46;
  if (c.receiptStatus === "reverted") {
    if (code === indicator("0xef0100", c.initialDelegate)) return { swept: false, state: "rolled-back" };
    if (is23 && code.startsWith("0xef0101")) throw new AtomicSweepStateError("rollback-left-ef0101", code);
    if (is23 && code.startsWith("0xef0100")) throw new AtomicSweepStateError("rollback-wrong-delegate", code);
    throw new AtomicSweepStateError("unexpected-code", code);
  }
  if (is23 && code.startsWith("0xef0100")) throw new AtomicSweepStateError("missing-selfdelegate", code);
  if (!(is23 && code.startsWith("0xef0101"))) throw new AtomicSweepStateError("unexpected-code", code);
  if (code !== indicator("0xef0101", c.pinnedDelegate)) throw new AtomicSweepStateError("wrong-selfdelegate", code);
  if (c.pinnedCodeHashes) {
    const h = c.delegateCode ? runtimeCodeHash(c.delegateCode).toLowerCase() : "";
    if (!lower(c.pinnedCodeHashes).has(h)) throw new AtomicSweepStateError("unpinned-codehash", code);
  }
  return { swept: true, state: "self-delegated" };
}


// ---------------------------------------------------------------- verifier pin (extends the 11 Dec guard)
//
// The 11 Dec rule pins a delegate by its runtime code hash. The same rule applies to every verifier this repo
// points at: EIP-8141 protocol verifiers (SECP256K1_VERIFIER in frames8141.ts, leanSPHINCS, ML-DSA-44) and any
// verifier contract a delegate calls. On 11 Dec the leanSPHINCS set at 0x81a3 was replaced in place
// (ethereum-magicians.org/t/30775/6): same address, different scheme. An address alone does not say which
// verifier answers.
//
// - Code at the address: keccak256(code) must be one of the reviewed hashes.
// - No code (protocol precompile): EXTCODEHASH cannot pin it, so the caller must allow precompiles explicitly and
//   pass known-answer tests (at least one must verify and one must fail) that run through eth_call.

/** Provisional EIP-8141 protocol verifier addresses. Refused as 7702 delegates by default. */
export const EIP8141_VERIFIERS = {
  secp256k1: "0x00000000000000000000000000000000000081a1",
  leanSphincs: "0x00000000000000000000000000000000000081a3",
  mlDsa44: "0x00000000000000000000000000000000000081a4",
} as const satisfies Record<string, Address>;

/** EIP8141_VERIFIERS as a list, the default for DelegateGuardOptions.eip8141Verifiers. */
export const DEFAULT_EIP8141_VERIFIERS: readonly Address[] = Object.values(EIP8141_VERIFIERS);

export type VerifierPinReason =
  | "invalid-address"
  | "delegated-eoa"
  | "unpinned-codehash"
  | "precompile-not-allowed"
  | "kat-missing"
  | "kat-failed";

export class UnpinnedVerifierError extends Error {
  constructor(public readonly verifier: string, public readonly reason: VerifierPinReason, detail = "") {
    super("refusing verifier " + verifier + ": " + reason + (detail ? " (" + detail + ")" : ""));
    this.name = "UnpinnedVerifierError";
  }
}

export interface VerifierPinOptions {
  getCode: (address: Address) => Promise<Hex | undefined | null>;
  /** Reviewed keccak256(runtime code) values. Required for a verifier that has code. */
  pinnedCodeHashes?: readonly string[];
  /** Accept an address without code (protocol precompile), pinned by known-answer tests instead. */
  allowPrecompile?: boolean;
  /** eth_call(address, data) returning the raw output. Needed for precompiles. */
  call?: (address: Address, data: Hex) => Promise<Hex>;
  /** Known-answer tests for a precompile: inputs that must verify (valid) and must not. */
  kats?: readonly { input: Hex; valid: boolean }[];
}

export type PinnedVerifier =
  | { kind: "contract"; address: Address; codeHash: Hex }
  | { kind: "precompile"; address: Address; katsPassed: number };

/** One 32-byte word equal to 0 or 1, else null. */
export function verifierWord(raw: string): boolean | null {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(raw)) return null;
  const v = BigInt(raw);
  return v === 1n ? true : v === 0n ? false : null;
}

/** Throws UnpinnedVerifierError unless the verifier at this address is the reviewed one. Run it again after every fork. */
export async function assertVerifierPinned(verifier: string, opts: VerifierPinOptions): Promise<PinnedVerifier> {
  if (!isAddress(verifier, { strict: false }) || BigInt(verifier) === 0n) throw new UnpinnedVerifierError(verifier, "invalid-address");
  const addr = getAddress(verifier);
  const code = ((await opts.getCode(addr)) ?? "0x").toLowerCase() as Hex;

  if (code.length > 2) {
    if (code.startsWith("0xef01")) throw new UnpinnedVerifierError(verifier, "delegated-eoa");
    const h = runtimeCodeHash(code);
    if (!lower(opts.pinnedCodeHashes).has(h.toLowerCase())) throw new UnpinnedVerifierError(verifier, "unpinned-codehash", h);
    return { kind: "contract", address: addr, codeHash: h };
  }

  if (!opts.allowPrecompile) throw new UnpinnedVerifierError(verifier, "precompile-not-allowed");
  const kats = opts.kats ?? [];
  if (!opts.call || !kats.some((k) => k.valid) || !kats.some((k) => !k.valid)) throw new UnpinnedVerifierError(verifier, "kat-missing");
  for (const [i, k] of kats.entries()) {
    let got: boolean | null;
    try {
      got = verifierWord(await opts.call(addr, k.input));
    } catch {
      got = null;
    }
    if (got !== k.valid) throw new UnpinnedVerifierError(verifier, "kat-failed", "kat " + i);
  }
  return { kind: "precompile", address: addr, katsPassed: kats.length };
}


// ---------------------------------------------------------------- delegate -> verifier pin (EXTCODEHASH)
//
// A delegate pinned by its own runtime code hash (assertSelfDelegateSafe) still calls out to a verifier. The
// LeanSphincsOwner7702 delegates keep VERIFIER and VERIFIER_CODEHASH as immutables and revert while
// EXTCODEHASH(VERIFIER) != VERIFIER_CODEHASH. A wallet should not sign an authorization to such a delegate while
// that check already fails: the funds would sit until the account is re-delegated. So before signing:
//   1. read VERIFIER() and VERIFIER_CODEHASH() from the delegate (eth_call),
//   2. EXTCODEHASH of the verifier now (keccak256 of eth_getCode) must equal the delegate's VERIFIER_CODEHASH,
//   3. and that hash must be one the caller reviewed (pinnedVerifierCodeHashes).
// A verifier without code (protocol precompile) cannot be pinned this way and is refused here; use
// assertVerifierPinned with known-answer tests for that case.

export const VERIFIER_PIN_SELECTORS = {
  VERIFIER: toFunctionSelector("VERIFIER()"),
  VERIFIER_CODEHASH: toFunctionSelector("VERIFIER_CODEHASH()"),
} as const;

export type DelegateVerifierReason =
  | "no-verifier-getters"
  | "bad-getter-output"
  | "verifier-no-code"
  | "verifier-codehash-mismatch"
  | "verifier-unreviewed";

export class DelegateVerifierError extends Error {
  constructor(public readonly delegate: string, public readonly reason: DelegateVerifierReason, detail = "") {
    super("refusing EIP-7702 delegate " + delegate + ": " + reason + (detail ? " (" + detail + ")" : ""));
    this.name = "DelegateVerifierError";
  }
}

export interface DelegateVerifierPinOptions {
  getCode: (address: Address) => Promise<Hex | undefined | null>;
  /** eth_call(to, data) returning the raw output. */
  call: (address: Address, data: Hex) => Promise<Hex>;
  /** Reviewed verifier runtime code hashes. The delegate's VERIFIER_CODEHASH must be one of them. */
  pinnedVerifierCodeHashes: readonly string[];
}

export type DelegateVerifierPin = { delegate: Address; verifier: Address; codeHash: Hex };

/** True when the delegate's runtime code has PUSH4 for both getters (the LeanSphincsOwner7702 layout). */
export function codeHasVerifierGetters(code: Hex): boolean {
  const c = code.toLowerCase();
  return c.includes("63" + VERIFIER_PIN_SELECTORS.VERIFIER.slice(2)) && c.includes("63" + VERIFIER_PIN_SELECTORS.VERIFIER_CODEHASH.slice(2));
}

/** Throws DelegateVerifierError unless EXTCODEHASH(delegate.VERIFIER()) == delegate.VERIFIER_CODEHASH() and that hash is reviewed. */
export async function assertDelegateVerifierPinned(delegate: string, opts: DelegateVerifierPinOptions): Promise<DelegateVerifierPin> {
  const d = getAddress(delegate);
  const word = async (sel: Hex): Promise<Hex> => {
    let raw: Hex;
    try {
      raw = await opts.call(d, sel);
    } catch {
      throw new DelegateVerifierError(delegate, "no-verifier-getters");
    }
    if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(raw)) throw new DelegateVerifierError(delegate, "bad-getter-output", sel);
    return raw.toLowerCase() as Hex;
  };
  const vWord = await word(VERIFIER_PIN_SELECTORS.VERIFIER);
  if (vWord.slice(2, 26) !== "0".repeat(24) || BigInt(vWord) === 0n) throw new DelegateVerifierError(delegate, "bad-getter-output", "VERIFIER");
  const verifier = getAddress("0x" + vWord.slice(26));
  const pinned = await word(VERIFIER_PIN_SELECTORS.VERIFIER_CODEHASH);

  const code = ((await opts.getCode(verifier)) ?? "0x").toLowerCase() as Hex;
  if (code.length <= 2) throw new DelegateVerifierError(delegate, "verifier-no-code", verifier);
  const now = runtimeCodeHash(code).toLowerCase() as Hex;
  if (now !== pinned) throw new DelegateVerifierError(delegate, "verifier-codehash-mismatch", "got " + now + ", delegate pins " + pinned);
  if (!lower(opts.pinnedVerifierCodeHashes).has(now)) throw new DelegateVerifierError(delegate, "verifier-unreviewed", now);
  return { delegate: d, verifier, codeHash: now };
}

/**
 * assertSelfDelegateSafe plus the verifier pin: when the delegate's code exposes VERIFIER() and
 * VERIFIER_CODEHASH(), the verifier it calls must match right now. With requireVerifier, a delegate without the
 * getters is refused as well.
 */
export async function assertSelfDelegateAndVerifierSafe(
  delegate: string,
  opts: DelegateGuardOptions & Omit<DelegateVerifierPinOptions, "getCode"> & { requireVerifier?: boolean },
): Promise<{ delegate: Address; verifier: DelegateVerifierPin | null }> {
  const addr = await assertSelfDelegateSafe(delegate, opts);
  const code = ((await opts.getCode(addr)) ?? "0x") as Hex;
  if (!codeHasVerifierGetters(code)) {
    if (opts.requireVerifier) throw new DelegateVerifierError(delegate, "no-verifier-getters");
    return { delegate: addr, verifier: null };
  }
  return { delegate: addr, verifier: await assertDelegateVerifierPinned(addr, opts) };
}
