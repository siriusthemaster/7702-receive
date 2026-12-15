import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, keccak256, type Address, type Hex } from "viem";
import {
  addressOnlyRefusal,
  assertSelfDelegateSafe,
  assertVerifierPinned,
  DEFAULT_EIP8141_VERIFIERS,
  EIP8141_VERIFIERS,
  UnpinnedVerifierError,
  UnsafeDelegateError,
  verifierWord,
  type VerifierPinReason,
} from "../src/delegateGuard.js";

// Verifier pin: the 11 Dec delegate rule (an address says where code is, a hash says which code it is),
// extended to every verifier we point at. leanSPHINCS at 0x81a3 was replaced in place on 11 Dec.
const V = "0x00000000000000000000000000000000000Ab0de" as Address;
const CODE_A = "0x6080604052600160005260206000f3" as Hex;
const CODE_B = "0x6080604052600060005260206000f3" as Hex;
const word = (b: boolean) => ("0x" + (b ? "1" : "0").padStart(64, "0")) as Hex;
const VALID = "0xaa" as Hex;
const INVALID = "0xbb" as Hex;
const KATS = [{ input: VALID, valid: true }, { input: INVALID, valid: false }];

const refused = async (p: Promise<unknown>, reason: VerifierPinReason) =>
  assert.rejects(p, (e: unknown) => e instanceof UnpinnedVerifierError && e.reason === reason);

test("verifier with code: accepted only when its code hash is pinned", async () => {
  const ok = await assertVerifierPinned(V, { getCode: async () => CODE_A, pinnedCodeHashes: [keccak256(CODE_A)] });
  assert.deepEqual(ok, { kind: "contract", address: getAddress(V), codeHash: keccak256(CODE_A) });
});

test("in-place replacement at the same address is refused", async () => {
  await refused(assertVerifierPinned(V, { getCode: async () => CODE_B, pinnedCodeHashes: [keccak256(CODE_A)] }), "unpinned-codehash");
});

test("code but no pins: never trusted by address", async () => {
  await refused(assertVerifierPinned(V, { getCode: async () => CODE_A }), "unpinned-codehash");
  await refused(assertVerifierPinned(V, { getCode: async () => CODE_A, pinnedCodeHashes: [] }), "unpinned-codehash");
});

test("delegated EOA, zero and malformed addresses are refused", async () => {
  const ind = ("0xef0100" + "11".repeat(20)) as Hex;
  await refused(assertVerifierPinned(V, { getCode: async () => ind, pinnedCodeHashes: [keccak256(ind)] }), "delegated-eoa");
  const ind1 = ("0xef0101" + "11".repeat(20)) as Hex;
  await refused(assertVerifierPinned(V, { getCode: async () => ind1, pinnedCodeHashes: [keccak256(ind1)] }), "delegated-eoa");
  await refused(assertVerifierPinned("0x0000000000000000000000000000000000000000", { getCode: async () => CODE_A }), "invalid-address");
  await refused(assertVerifierPinned("0x1234", { getCode: async () => CODE_A }), "invalid-address");
});

test("precompile (no code): needs allowPrecompile, eth_call and both KAT kinds", async () => {
  const call = async (_a: Address, d: Hex) => word(d === VALID);
  await refused(assertVerifierPinned(EIP8141_VERIFIERS.leanSphincs, { getCode: async () => "0x", call, kats: KATS }), "precompile-not-allowed");
  await refused(assertVerifierPinned(EIP8141_VERIFIERS.leanSphincs, { getCode: async () => "0x", allowPrecompile: true, kats: KATS }), "kat-missing");
  await refused(assertVerifierPinned(EIP8141_VERIFIERS.leanSphincs, { getCode: async () => "0x", allowPrecompile: true, call, kats: [KATS[0]!] }), "kat-missing");
  const ok = await assertVerifierPinned(EIP8141_VERIFIERS.leanSphincs, { getCode: async () => "0x", allowPrecompile: true, call, kats: KATS });
  assert.deepEqual(ok, { kind: "precompile", address: "0x00000000000000000000000000000000000081a3", katsPassed: 2 });
});

test("precompile replaced in place, or accepting everything, fails its KATs", async () => {
  const base = { getCode: async () => "0x" as Hex, allowPrecompile: true, kats: KATS };
  await refused(assertVerifierPinned(EIP8141_VERIFIERS.leanSphincs, { ...base, call: async () => word(false) }), "kat-failed");
  await refused(assertVerifierPinned(EIP8141_VERIFIERS.leanSphincs, { ...base, call: async () => word(true) }), "kat-failed");
  await refused(assertVerifierPinned(EIP8141_VERIFIERS.leanSphincs, { ...base, call: async () => "0x" }), "kat-failed");
  await refused(assertVerifierPinned(EIP8141_VERIFIERS.leanSphincs, { ...base, call: async () => { throw new Error("rpc"); } }), "kat-failed");
});

test("verifierWord accepts exactly one 0/1 word", () => {
  assert.equal(verifierWord(word(true)), true);
  assert.equal(verifierWord(word(false)), false);
  assert.equal(verifierWord("0x" + "0".repeat(63) + "2"), null);
  assert.equal(verifierWord(word(true) + "00"), null);
});

test("EIP-8141 verifiers are refused as 7702 delegates by default, from the address alone", async () => {
  assert.equal(DEFAULT_EIP8141_VERIFIERS.length, 3);
  for (const v of DEFAULT_EIP8141_VERIFIERS) {
    assert.equal(addressOnlyRefusal(v), "eip8141-verifier");
    let reads = 0;
    await assert.rejects(
      assertSelfDelegateSafe(v.toUpperCase().replace("0X", "0x"), { getCode: async () => { reads++; return CODE_A; } }),
      (e: unknown) => e instanceof UnsafeDelegateError && e.reason === "eip8141-verifier",
    );
    assert.equal(reads, 0);
  }
  // An explicit list replaces the default (per-chain addresses).
  assert.equal(addressOnlyRefusal(EIP8141_VERIFIERS.leanSphincs, { eip8141Verifiers: [V] }), null);
  assert.equal(addressOnlyRefusal(V, { eip8141Verifiers: [V] }), "eip8141-verifier");
});
