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
import { getAddress, isAddress, type Address, type Hex } from "viem";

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

export type GuardReason =
  | "invalid-address"
  | "zero-address"
  | "precompile"
  | "system-contract"
  | "eip8141-verifier"
  | "denylisted"
  | "no-code"
  | "delegated-eoa"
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
  /** Known EIP-8141 verifier addresses (frame-tx default verifiers etc.) for this chain. */
  eip8141Verifiers?: readonly string[];
  /** Any other addresses to refuse from the address alone. */
  denylist?: readonly string[];
  /** Highest precompile address to refuse (default PRECOMPILE_MAX). */
  precompileMax?: bigint;
  /** Delegates the caller already reviewed as having a non-ECDSA path. Still must have code. */
  nonEcdsaAllowlist?: readonly string[];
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
  if (lower(opts.eip8141Verifiers).has(a)) return "eip8141-verifier";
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
 * has runtime code that is not itself a 7702 delegation, and has a non-ECDSA authorization path.
 */
export async function assertSelfDelegateSafe(delegate: string, opts: DelegateGuardOptions): Promise<Address> {
  const why = addressOnlyRefusal(delegate, opts);
  if (why) throw new UnsafeDelegateError(delegate, why);
  const addr = getAddress(delegate);

  const code = (await opts.getCode(addr)) ?? "0x";
  if (code === "0x" || code.length <= 2) throw new UnsafeDelegateError(delegate, "no-code");
  if (code.toLowerCase().startsWith("0xef01")) throw new UnsafeDelegateError(delegate, "delegated-eoa");

  if (lower(opts.nonEcdsaAllowlist).has(addr.toLowerCase())) return addr;
  const ok = opts.hasNonEcdsaPath ? await opts.hasNonEcdsaPath(addr, code) : codeHasRecoveryPath(code);
  if (!ok) throw new UnsafeDelegateError(delegate, "ecdsa-only");
  return addr;
}
