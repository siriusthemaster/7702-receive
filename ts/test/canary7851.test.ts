import { test } from "node:test";
import assert from "node:assert/strict";
import type { Address, Hex } from "viem";
import {
  chainsWithLiveEcdsa,
  classifyAccountCode,
  ecdsaLive,
  planSelfDelegate,
  type MigrationInput,
} from "../src/canary7851.js";
import { assertEcdsaLive, EcdsaRetiredError } from "../src/receive.js";

const D = "0x4444444444444444444444444444444444444444" as Address;
const R = "0x5555555555555555555555555555555555555555" as Address;
const ef = (p: string, a: string) => (p + a.slice(2)) as Hex;
const okCanary = { succeeded: true, nonceBefore: 2n, nonceAfter: 3n, balanceDelta: 0n, lastStepBeforeSwitch: true };
const base: MigrationInput = { chainId: 7, activeChains: [7], code: ef("0xef0100", D), recovery: R, recoveryCode: "0x6000", canary: okCanary };

test("detects 0xef0101, not only 0xef0100", () => {
  assert.deepEqual(classifyAccountCode(ef("0xef0100", D)), { kind: "ef0100", delegate: D });
  assert.deepEqual(classifyAccountCode(ef("0xEF0101", D.toUpperCase().replace("0X", "0x"))), { kind: "ef0101", delegate: D });
  assert.equal(classifyAccountCode("0x").kind, "empty");
  assert.equal(classifyAccountCode(undefined).kind, "empty");
  for (const c of [ef("0xef0102", D), (ef("0xef0101", D) + "00") as Hex, "0x6080604052" as Hex]) assert.equal(classifyAccountCode(c).kind, "other");
  assert.equal(ecdsaLive(ef("0xef0100", D)), true);
  assert.equal(ecdsaLive("0x"), true);
  assert.equal(ecdsaLive(ef("0xef0101", D)), false);
});

test("plan: canary then SETSELFDELEGATE when everything checks out", () => {
  assert.deepEqual(planSelfDelegate(base), { ok: true, mode: "disable-ecdsa", steps: ["canary", "setSelfDelegate"] });
  assert.deepEqual(planSelfDelegate({ ...base, code: ef("0xef0101", D) }), { ok: true, mode: "redelegate", steps: ["canary", "setSelfDelegate"] });
});

test("plan: per-chain fork gate", () => {
  assert.deepEqual(planSelfDelegate({ ...base, activeChains: [1] }), { ok: false, reason: "fork-not-active" });
  assert.deepEqual(planSelfDelegate({ ...base, activeChains: [] }), { ok: false, reason: "fork-not-active" });
});

test("plan: canary required and must show exactly one zero-effect step", () => {
  const no = (patch: Partial<MigrationInput>, reason: string) => assert.deepEqual(planSelfDelegate({ ...base, ...patch }), { ok: false, reason });
  no({ canary: undefined }, "canary-not-run");
  no({ canary: { ...okCanary, succeeded: false } }, "canary-failed");
  no({ canary: { ...okCanary, nonceAfter: 2n } }, "canary-failed");
  no({ canary: { ...okCanary, nonceAfter: 4n } }, "canary-failed");
  no({ canary: { ...okCanary, balanceDelta: -1n } }, "canary-failed");
  no({ canary: { ...okCanary, lastStepBeforeSwitch: false } }, "canary-failed");
  no({ recovery: null }, "no-non-ecdsa-path");
  no({ recovery: "0x0000000000000000000000000000000000000000" }, "no-non-ecdsa-path");
  no({ recoveryCode: "0x" }, "recovery-is-eoa");
  no({ code: "0x" }, "not-delegated");
  no({ code: "0x6080604052" }, "unknown-code");
});

test("per-chain: chains where the retired key still controls the address", () => {
  assert.deepEqual(chainsWithLiveEcdsa({ 1: ef("0xef0100", D), 8453: "0x", 7: ef("0xef0101", D), 10: "0x6080" }), [1, 8453]);
});

test("receive: an 0xef0101 account is refused before any ECDSA sweep is signed", async () => {
  const client = (code: Hex | undefined) => ({ getCode: async () => code }) as never;
  await assertEcdsaLive(client(undefined), D);
  await assertEcdsaLive(client(ef("0xef0100", D)), D);
  await assert.rejects(assertEcdsaLive(client(ef("0xef0101", D)), D), (e: unknown) => e instanceof EcdsaRetiredError && e.account === D);
});
