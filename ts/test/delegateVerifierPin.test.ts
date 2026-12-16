import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, keccak256, type Address, type Hex } from "viem";
import {
  assertDelegateVerifierPinned,
  assertSelfDelegateAndVerifierSafe,
  codeHasVerifierGetters,
  DelegateVerifierError,
  UnsafeDelegateError,
  VERIFIER_PIN_SELECTORS,
  type DelegateVerifierReason,
} from "../src/delegateGuard.js";

// Delegate -> verifier EXTCODEHASH pin. Mocks only: no RPC, no keys.
const DELEGATE = "0x00000000000000000000000000000000000De1e9" as Address;
const VERIFIER = "0x00000000000000000000000000000000000Ab0de" as Address;
const V_CODE_A = "0x6080604052600160005260206000f3" as Hex;
const V_CODE_B = "0x6080604052600060005260206000f3" as Hex;
const HA = keccak256(V_CODE_A);
// Runtime code that carries PUSH4 for both getters plus a recovery-less body.
const DELEGATE_CODE = ("0x6080" + "63" + VERIFIER_PIN_SELECTORS.VERIFIER.slice(2) + "63" + VERIFIER_PIN_SELECTORS.VERIFIER_CODEHASH.slice(2) + "00") as Hex;
const pad = (h: string) => ("0x" + h.replace(/^0x/, "").toLowerCase().padStart(64, "0")) as Hex;

function chain(o: { verifierCode?: Hex; pinnedInDelegate?: Hex; verifierAddr?: Hex | null; throwOnCall?: boolean } = {}) {
  const verifierCode = o.verifierCode ?? V_CODE_A;
  return {
    getCode: async (a: Address) => (a.toLowerCase() === DELEGATE.toLowerCase() ? DELEGATE_CODE : a.toLowerCase() === VERIFIER.toLowerCase() ? verifierCode : "0x") as Hex,
    call: async (_a: Address, data: Hex) => {
      if (o.throwOnCall) throw new Error("execution reverted");
      if (data === VERIFIER_PIN_SELECTORS.VERIFIER) return o.verifierAddr === null ? ("0x" as Hex) : pad(o.verifierAddr ?? VERIFIER);
      if (data === VERIFIER_PIN_SELECTORS.VERIFIER_CODEHASH) return pad(o.pinnedInDelegate ?? HA);
      throw new Error("unknown selector");
    },
  };
}
const refused = (p: Promise<unknown>, reason: DelegateVerifierReason) =>
  assert.rejects(p, (e: unknown) => e instanceof DelegateVerifierError && e.reason === reason);

test("selectors are the LeanSphincsOwner7702 getters", () => {
  // forge inspect src/LeanSphincsOwner7702.sol:LeanSphincsOwner7702 methodIdentifiers
  assert.equal(VERIFIER_PIN_SELECTORS.VERIFIER, "0x08c84e70");
  assert.equal(VERIFIER_PIN_SELECTORS.VERIFIER_CODEHASH, "0x85496d60");
  assert.equal(codeHasVerifierGetters(DELEGATE_CODE), true);
  assert.equal(codeHasVerifierGetters("0x6080" as Hex), false);
});

test("accepted when EXTCODEHASH(VERIFIER) equals the delegate's pin and the pin is reviewed", async () => {
  const ok = await assertDelegateVerifierPinned(DELEGATE, { ...chain(), pinnedVerifierCodeHashes: [HA] });
  assert.deepEqual(ok, { delegate: getAddress(DELEGATE), verifier: getAddress(VERIFIER), codeHash: HA.toLowerCase() });
});

test("verifier replaced in place (same address, other code) is refused", async () => {
  await refused(assertDelegateVerifierPinned(DELEGATE, { ...chain({ verifierCode: V_CODE_B }), pinnedVerifierCodeHashes: [HA] }), "verifier-codehash-mismatch");
});

test("matching but unreviewed verifier is refused", async () => {
  const hb = keccak256(V_CODE_B);
  await refused(assertDelegateVerifierPinned(DELEGATE, { ...chain({ verifierCode: V_CODE_B, pinnedInDelegate: hb }), pinnedVerifierCodeHashes: [HA] }), "verifier-unreviewed");
  await refused(assertDelegateVerifierPinned(DELEGATE, { ...chain(), pinnedVerifierCodeHashes: [] }), "verifier-unreviewed");
});

test("verifier without code (precompile or self-destructed) is refused here", async () => {
  await refused(assertDelegateVerifierPinned(DELEGATE, { ...chain({ verifierCode: "0x" as Hex }), pinnedVerifierCodeHashes: [HA] }), "verifier-no-code");
});

test("missing or malformed getters are refused", async () => {
  await refused(assertDelegateVerifierPinned(DELEGATE, { ...chain({ throwOnCall: true }), pinnedVerifierCodeHashes: [HA] }), "no-verifier-getters");
  await refused(assertDelegateVerifierPinned(DELEGATE, { ...chain({ verifierAddr: null }), pinnedVerifierCodeHashes: [HA] }), "bad-getter-output");
  await refused(assertDelegateVerifierPinned(DELEGATE, { ...chain({ verifierAddr: ("0x" + "ff".repeat(32)) as Hex }), pinnedVerifierCodeHashes: [HA] }), "bad-getter-output");
  await refused(assertDelegateVerifierPinned(DELEGATE, { ...chain({ verifierAddr: "0x0" as Hex }), pinnedVerifierCodeHashes: [HA] }), "bad-getter-output");
});

test("combined guard: delegate hash pin first, then the verifier pin", async () => {
  const c = chain();
  const pinnedCodeHashes = [keccak256(DELEGATE_CODE)];
  const ok = await assertSelfDelegateAndVerifierSafe(DELEGATE, { ...c, pinnedCodeHashes, pinnedVerifierCodeHashes: [HA] });
  assert.equal(ok.verifier?.codeHash, HA.toLowerCase());
  await refused(assertSelfDelegateAndVerifierSafe(DELEGATE, { ...chain({ verifierCode: V_CODE_B }), pinnedCodeHashes, pinnedVerifierCodeHashes: [HA] }), "verifier-codehash-mismatch");
  await assert.rejects(assertSelfDelegateAndVerifierSafe(DELEGATE, { ...c, pinnedCodeHashes: [], pinnedVerifierCodeHashes: [HA] }), UnsafeDelegateError);
});

test("combined guard: delegate without getters passes unless requireVerifier", async () => {
  const plain = ("0x6080" + "63ddceafa9" + "63071afc01") as Hex;
  const getCode = async () => plain;
  const call = async () => "0x" as Hex;
  const ok = await assertSelfDelegateAndVerifierSafe(DELEGATE, { getCode, call, pinnedVerifierCodeHashes: [HA] });
  assert.equal(ok.verifier, null);
  await refused(assertSelfDelegateAndVerifierSafe(DELEGATE, { getCode, call, pinnedVerifierCodeHashes: [HA], requireVerifier: true }), "no-verifier-getters");
});
