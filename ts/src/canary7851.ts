/**
 * Wallet-side plan for an EIP-7851 SETSELFDELEGATE migration, with the two checks from the Glaux migration notes
 * (ethereum-magicians.org/t/22344/42):
 *
 * 1. Liveness canary. Disabling the EOA key is one-way. Before the switch, in the same transaction, the
 *    non-ECDSA path must actually authorize something (a zero-effect spend) and the account state must show it.
 *    "A recovery is set" is not enough: a dead or misconfigured recovery would lock the funds.
 * 2. Per-chain fork gate. 0xA7 on a chain without EIP-7851 is an invalid opcode that burns the gas limit and
 *    leaves the EOA delegated. 0xef0101 is per-chain state: the retired ECDSA key still owns the same address on
 *    every chain where the migration has not run.
 *
 * Detection reads both indicator versions. A check that only knows 0xef0100 treats 0xef0101 as ordinary
 * bytecode and misses that ECDSA is already off.
 */
import type { Address, Hex } from "viem";

export type AccountCodeKind = "empty" | "ef0100" | "ef0101" | "other";

/** Classifies raw account code (not followed). 23 bytes and the exact prefix, nothing else counts. */
export function classifyAccountCode(code: Hex | null | undefined): { kind: AccountCodeKind; delegate?: Address } {
  const c = (code ?? "0x").toLowerCase();
  if (c === "0x") return { kind: "empty" };
  if (c.length === 2 + 46 && c.startsWith("0xef0100")) return { kind: "ef0100", delegate: ("0x" + c.slice(8)) as Address };
  if (c.length === 2 + 46 && c.startsWith("0xef0101")) return { kind: "ef0101", delegate: ("0x" + c.slice(8)) as Address };
  return { kind: "other" };
}

/** True when the protocol ECDSA key still authorizes for this account on this chain (empty or 0xef0100). */
export function ecdsaLive(code: Hex | null | undefined): boolean {
  const k = classifyAccountCode(code).kind;
  return k === "empty" || k === "ef0100";
}

/** Result of the canary, read back from a simulation (eth_call or a trace) of the migration transaction. */
export interface CanaryObservation {
  /** The zero-effect non-ECDSA call succeeded. */
  succeeded: boolean;
  /** Account nonce (sweep nonce) before and after the canary call. Must move by exactly one. */
  nonceBefore: bigint;
  nonceAfter: bigint;
  /** Nothing may leave the account during the canary. */
  balanceDelta: bigint;
  /** No other nonce-consuming step ran between the canary and SETSELFDELEGATE. */
  lastStepBeforeSwitch: boolean;
}

export interface MigrationInput {
  chainId: number;
  /** Chains where EIP-7851 (0xA7) is active. Per chain; never inferred from another chain. */
  activeChains: readonly number[];
  /** Raw code of the account on this chain. */
  code: Hex | null | undefined;
  /** The account's non-ECDSA authority (e.g. StealthSweep7702.recovery()), or null. */
  recovery: Address | null;
  /** Runtime code at recovery: an address without code is just another ECDSA key, not a canary. */
  recoveryCode: Hex | null | undefined;
  canary?: CanaryObservation;
}

export type MigrationRefusal =
  | "fork-not-active"
  | "not-delegated"
  | "unknown-code"
  | "no-non-ecdsa-path"
  | "recovery-is-eoa"
  | "canary-not-run"
  | "canary-failed";

export type MigrationStep = "canary" | "setSelfDelegate";

export type MigrationPlan =
  | { ok: true; mode: "disable-ecdsa" | "redelegate"; steps: MigrationStep[] }
  | { ok: false; reason: MigrationRefusal };

/** Decides whether a SETSELFDELEGATE may be sent on this chain. Pure: feed it RPC reads and a simulation. */
export function planSelfDelegate(m: MigrationInput): MigrationPlan {
  const { kind } = classifyAccountCode(m.code);
  if (kind === "empty") return { ok: false, reason: "not-delegated" };
  if (kind === "other") return { ok: false, reason: "unknown-code" };
  if (!m.activeChains.includes(m.chainId)) return { ok: false, reason: "fork-not-active" };
  if (!m.recovery || BigInt(m.recovery) === 0n) return { ok: false, reason: "no-non-ecdsa-path" };
  if (!m.recoveryCode || m.recoveryCode === "0x") return { ok: false, reason: "recovery-is-eoa" };
  if (!m.canary) return { ok: false, reason: "canary-not-run" };
  const c = m.canary;
  if (!c.succeeded || c.nonceAfter !== c.nonceBefore + 1n || c.balanceDelta !== 0n || !c.lastStepBeforeSwitch) {
    return { ok: false, reason: "canary-failed" };
  }
  return { ok: true, mode: kind === "ef0100" ? "disable-ecdsa" : "redelegate", steps: ["canary", "setSelfDelegate"] };
}

/** Chains (by id) where the ECDSA key still controls the address. Show these to the user after a migration. */
export function chainsWithLiveEcdsa(codeByChain: Readonly<Record<number, Hex | null | undefined>>): number[] {
  return Object.entries(codeByChain)
    .filter(([, code]) => ecdsaLive(code))
    .map(([id]) => Number(id))
    .sort((a, b) => a - b);
}
