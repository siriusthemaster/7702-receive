import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import type { Address, Hex } from "viem";
import {
  addressOnlyRefusal,
  assertSelfDelegateSafe,
  codeHasRecoveryPath,
  RECOVERY_SELECTORS,
  UnsafeDelegateError,
  type GuardReason,
} from "../src/delegateGuard.js";

const SWEEP = "0x1111111111111111111111111111111111111111" as Address; // stand-in for the sweep delegate
const EOA = "0x2222222222222222222222222222222222222222" as Address;
const VERIFIER = "0x3333333333333333333333333333333333333333" as Address;

// Synthetic runtime code: dispatcher with PUSH4 selectors (what solc emits).
const push4 = (sel: string) => "63" + sel.slice(2) + "8114";
const ECDSA_ONLY = ("0x6080604052" + push4("0x70ee11ba") + push4("0x19822f7c") + "00") as Hex; // exit, validateUserOp
const WITH_RECOVERY = ("0x6080604052" + push4("0x70ee11ba") + push4(RECOVERY_SELECTORS.recovery) +
  push4(RECOVERY_SELECTORS.recoveryExit) + "00") as Hex;

function codeMap(m: Record<string, Hex>) {
  const calls: string[] = [];
  return {
    calls,
    getCode: async (a: Address) => {
      calls.push(a.toLowerCase());
      return m[a.toLowerCase()];
    },
  };
}

async function refuses(p: Promise<unknown>, reason: GuardReason) {
  await assert.rejects(p, (e: unknown) => e instanceof UnsafeDelegateError && e.reason === reason);
}

test("refuses address(1) and address(0x100) from the address alone (no getCode call)", async () => {
  const c = codeMap({});
  await refuses(assertSelfDelegateSafe("0x0000000000000000000000000000000000000001", c), "precompile");
  await refuses(assertSelfDelegateSafe("0x0000000000000000000000000000000000000100", c), "precompile");
  await refuses(assertSelfDelegateSafe("0x0000000000000000000000000000000000000000", c), "zero-address");
  assert.deepEqual(c.calls, []);
});

test("refuses EIP-8141 verifiers and system contracts without state access", async () => {
  const c = codeMap({ [VERIFIER.toLowerCase()]: WITH_RECOVERY });
  await refuses(assertSelfDelegateSafe(VERIFIER, { ...c, eip8141Verifiers: [VERIFIER] }), "eip8141-verifier");
  await refuses(assertSelfDelegateSafe("0x000F3df6D732807Ef1319fB7B8bB8522d0Beac02", c), "system-contract");
  assert.deepEqual(c.calls, []);
  assert.equal(addressOnlyRefusal("0x0000000000000000000000000000000000000101"), null);
  assert.equal(addressOnlyRefusal("not an address"), "invalid-address");
});

test("refuses an EOA without code and a delegated EOA", async () => {
  await refuses(assertSelfDelegateSafe(EOA, codeMap({})), "no-code");
  await refuses(assertSelfDelegateSafe(EOA, codeMap({ [EOA.toLowerCase()]: "0x" })), "no-code");
  const delegated = ("0xef0100" + SWEEP.slice(2)) as Hex;
  await refuses(assertSelfDelegateSafe(EOA, codeMap({ [EOA.toLowerCase()]: delegated })), "delegated-eoa");
});

test("sweep delegate accepted only when a non-ECDSA path exists", async () => {
  const k = SWEEP.toLowerCase();
  await refuses(assertSelfDelegateSafe(SWEEP, codeMap({ [k]: ECDSA_ONLY })), "ecdsa-only");
  assert.equal(await assertSelfDelegateSafe(SWEEP, codeMap({ [k]: WITH_RECOVERY })), SWEEP);
  // reviewed allowlist wins over the selector heuristic, but code is still required
  assert.equal(await assertSelfDelegateSafe(SWEEP, { ...codeMap({ [k]: ECDSA_ONLY }), nonEcdsaAllowlist: [SWEEP] }), SWEEP);
  await refuses(assertSelfDelegateSafe(SWEEP, { ...codeMap({}), nonEcdsaAllowlist: [SWEEP] }), "no-code");
  // custom capability check
  await refuses(assertSelfDelegateSafe(SWEEP, { ...codeMap({ [k]: WITH_RECOVERY }), hasNonEcdsaPath: () => false }), "ecdsa-only");
});

// Real runtime code from the local forge build (skipped when contracts/out is absent).
const ART = (n: string, f: string) => new URL(`../../contracts/out/${f}/${n}.json`, import.meta.url);
for (const [name, file] of [["StealthSweepAccount", "StealthSweepAccount.sol"], ["StealthSweep7702", "StealthSweep7702.sol"]]) {
  const url = ART(name, file);
  test(`forge artifact ${name} has the recovery path`, { skip: !existsSync(url) }, async () => {
    const code = JSON.parse(readFileSync(url, "utf8")).deployedBytecode.object as Hex;
    assert.ok(codeHasRecoveryPath(code));
    assert.equal(await assertSelfDelegateSafe(SWEEP, codeMap({ [SWEEP.toLowerCase()]: code })), SWEEP);
  });
}
