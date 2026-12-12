import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import type { Hex } from "viem";
import {
  AtomicSweepStateError,
  checkAtomicSweepOutcome,
  PINNED_RUNTIME_CODEHASHES,
  type AtomicSweepReason,
} from "../src/delegateGuard.js";

// EIPs PR 12884: delegate + sweep + SETSELFDELEGATE in one tx; a top-level revert keeps 0xef0100 || initial.
const INITIAL = "0x1111111111111111111111111111111111111111";
const PINNED = "0x4444444444444444444444444444444444444444";
const OTHER = "0x5555555555555555555555555555555555555555";
const ef = (p: string, a: string) => (p + a.slice(2)) as Hex;

const ARTIFACT = new URL("../../contracts/out/StealthSweep7702.sol/StealthSweep7702.json", import.meta.url);
const pinnedCode = existsSync(ARTIFACT)
  ? (JSON.parse(readFileSync(ARTIFACT, "utf8")).deployedBytecode.object as Hex)
  : undefined;

const fails = (c: Parameters<typeof checkAtomicSweepOutcome>[0], reason: AtomicSweepReason) =>
  assert.throws(() => checkAtomicSweepOutcome(c), (e: unknown) => e instanceof AtomicSweepStateError && e.reason === reason);

const base = { initialDelegate: INITIAL, pinnedDelegate: PINNED };

test("atomic sweep: no receipt yet is never counted as swept", () => {
  assert.deepEqual(checkAtomicSweepOutcome({ ...base, receiptStatus: null, codeAtOutput: ef("0xef0101", PINNED) }),
    { swept: false, state: "pending" });
  assert.deepEqual(checkAtomicSweepOutcome({ ...base, receiptStatus: undefined, codeAtOutput: undefined }),
    { swept: false, state: "pending" });
});

test("atomic sweep: reverted receipt + 0xef0100||initial = rolled back, not swept", () => {
  assert.deepEqual(checkAtomicSweepOutcome({ ...base, receiptStatus: "reverted", codeAtOutput: ef("0xef0100", INITIAL.toUpperCase().replace("0X", "0x")) }),
    { swept: false, state: "rolled-back" });
});

test("atomic sweep: reverted receipt never accepts 0xef0101 or another delegate", () => {
  fails({ ...base, receiptStatus: "reverted", codeAtOutput: ef("0xef0101", PINNED) }, "rollback-left-ef0101");
  fails({ ...base, receiptStatus: "reverted", codeAtOutput: ef("0xef0101", INITIAL) }, "rollback-left-ef0101");
  fails({ ...base, receiptStatus: "reverted", codeAtOutput: ef("0xef0100", OTHER) }, "rollback-wrong-delegate");
  fails({ ...base, receiptStatus: "reverted", codeAtOutput: "0x" }, "unexpected-code");
});

test("atomic sweep: success needs exactly 0xef0101||pinned delegate", () => {
  assert.deepEqual(checkAtomicSweepOutcome({ ...base, receiptStatus: "success", codeAtOutput: ef("0xef0101", PINNED) }),
    { swept: true, state: "self-delegated" });
  fails({ ...base, receiptStatus: "success", codeAtOutput: ef("0xef0100", INITIAL) }, "missing-selfdelegate");
  fails({ ...base, receiptStatus: "success", codeAtOutput: ef("0xef0101", OTHER) }, "wrong-selfdelegate");
});

test("atomic sweep: forward-compatible, fails closed on any other code shape", () => {
  for (const code of ["0x6080604052", ef("0xef0102", PINNED), ef("0xef0101", PINNED) + "00", "0xef01" + PINNED.slice(2)] as Hex[]) {
    fails({ ...base, receiptStatus: "success", codeAtOutput: code }, "unexpected-code");
    assert.throws(() => checkAtomicSweepOutcome({ ...base, receiptStatus: "reverted", codeAtOutput: code }), AtomicSweepStateError);
  }
});

test("atomic sweep: pinned code hash checked on success (StealthSweep7702 artifact)", { skip: !pinnedCode }, () => {
  const pins = Object.values(PINNED_RUNTIME_CODEHASHES);
  const ok = { ...base, receiptStatus: "success" as const, codeAtOutput: ef("0xef0101", PINNED), pinnedCodeHashes: pins };
  assert.equal(checkAtomicSweepOutcome({ ...ok, delegateCode: pinnedCode }).swept, true);
  const tampered = (pinnedCode!.slice(0, -2) + (pinnedCode!.endsWith("00") ? "01" : "00")) as Hex;
  fails({ ...ok, delegateCode: tampered }, "unpinned-codehash");
  fails({ ...ok, delegateCode: undefined }, "unpinned-codehash");
});
