import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import type { Address, Hex } from "viem";
import {
  addressOnlyRefusal,
  assertSelfDelegateSafe,
  codeHasRecoveryPath,
  PINNED_RUNTIME_CODEHASHES,
  MAINNET_DEPLOYMENT,
  RECOVERY_SELECTORS,
  runtimeCodeHash,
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

// ---- 2026-12-11: codehash pin (EIP-7851 RECOVER checks the delegate's runtime code hash, EIPs PR 12903)

const flipByte = (code: Hex, i: number): Hex => {
  const b = code.slice(2);
  const at = 2 * i;
  const x = (parseInt(b.slice(at, at + 2), 16) ^ 0x01).toString(16).padStart(2, "0");
  return ("0x" + b.slice(0, at) + x + b.slice(at + 2)) as Hex;
};

test("codehash pin: pinned hash accepted, same code with 1 changed byte refused even if allowlisted", async () => {
  const k = SWEEP.toLowerCase();
  const pins = [runtimeCodeHash(WITH_RECOVERY)];
  assert.equal(await assertSelfDelegateSafe(SWEEP, { ...codeMap({ [k]: WITH_RECOVERY }), pinnedCodeHashes: pins }), SWEEP);
  // pinned hash is case-insensitive
  assert.equal(
    await assertSelfDelegateSafe(SWEEP, { ...codeMap({ [k]: WITH_RECOVERY }), pinnedCodeHashes: pins.map((p) => p.toUpperCase().replace("0X", "0x")) }),
    SWEEP,
  );
  // flip one byte: recovery selectors still present, address passes, allowlisted, still refused
  const tampered = flipByte(WITH_RECOVERY, WITH_RECOVERY.length / 2 - 2);
  assert.ok(codeHasRecoveryPath(tampered));
  await refuses(
    assertSelfDelegateSafe(SWEEP, { ...codeMap({ [k]: tampered }), pinnedCodeHashes: pins, nonEcdsaAllowlist: [SWEEP] }),
    "unpinned-codehash",
  );
  // an empty pin list refuses everything that reaches the code stage
  await refuses(assertSelfDelegateSafe(SWEEP, { ...codeMap({ [k]: WITH_RECOVERY }), pinnedCodeHashes: [] }), "unpinned-codehash");
  // pins do not override the code checks before them
  await refuses(assertSelfDelegateSafe(SWEEP, { ...codeMap({}), pinnedCodeHashes: pins }), "no-code");
  const delegated = ("0xef0101" + SWEEP.slice(2)) as Hex;
  await refuses(
    assertSelfDelegateSafe(EOA, { ...codeMap({ [EOA.toLowerCase()]: delegated }), pinnedCodeHashes: [runtimeCodeHash(delegated)] }),
    "delegated-eoa",
  );
});

test("codehash pin: precompile range and 0x100 still refused from the address alone", async () => {
  const c = codeMap({});
  const pins = [runtimeCodeHash(WITH_RECOVERY), PINNED_RUNTIME_CODEHASHES.StealthSweep7702];
  for (const a of ["0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000011", "0x0000000000000000000000000000000000000100"]) {
    await refuses(assertSelfDelegateSafe(a, { ...c, pinnedCodeHashes: pins }), "precompile");
  }
  await refuses(assertSelfDelegateSafe("0x0000000000000000000000000000000000000000", { ...c, pinnedCodeHashes: pins }), "zero-address");
  await refuses(assertSelfDelegateSafe("0x000F3df6D732807Ef1319fB7B8bB8522d0Beac02", { ...c, pinnedCodeHashes: pins }), "system-contract");
  assert.deepEqual(c.calls, []);
});

// Real build: the pin must equal keccak256 of the default-profile artifact and the Solidity constant.
const SWEEP_ART = ART("StealthSweep7702", "StealthSweep7702.sol");
test("codehash pin: StealthSweep7702 forge artifact matches PINNED_RUNTIME_CODEHASHES and the .sol pin", { skip: !existsSync(SWEEP_ART) }, async () => {
  const code = JSON.parse(readFileSync(SWEEP_ART, "utf8")).deployedBytecode.object as Hex;
  const pin = PINNED_RUNTIME_CODEHASHES.StealthSweep7702;
  assert.equal(runtimeCodeHash(code), pin);
  const sol = readFileSync(new URL("../../contracts/src/vendor/StealthSweep7702CodeHash.sol", import.meta.url), "utf8");
  assert.match(sol, new RegExp(`EXPECTED_RUNTIME_CODEHASH = ${pin};`));
  const k = SWEEP.toLowerCase();
  assert.equal(await assertSelfDelegateSafe(SWEEP, { ...codeMap({ [k]: code }), pinnedCodeHashes: [pin] }), SWEEP);
  // same bytecode, one byte changed in the CBOR metadata tail and one in the dispatcher: refused
  for (const i of [code.length / 2 - 2, 10]) {
    await refuses(assertSelfDelegateSafe(SWEEP, { ...codeMap({ [k]: flipByte(code, i) }), pinnedCodeHashes: [pin] }), "unpinned-codehash");
  }
  // the via-ir build of the same source is a different runtime and is not pinned
  const ir = new URL("../../contracts/out/StealthSweep7702.sol/StealthSweep7702.ir.json", import.meta.url);
  if (existsSync(ir)) {
    const irCode = JSON.parse(readFileSync(ir, "utf8")).deployedBytecode.object as Hex;
    await refuses(assertSelfDelegateSafe(SWEEP, { ...codeMap({ [k]: irCode }), pinnedCodeHashes: [pin] }), "unpinned-codehash");
  }
});

// Mainnet pin: the live runtime hash differs from the local build only in the CBOR metadata tail.
test("mainnet deployment pin: differs from local pin, equal once the metadata tail is stripped", { skip: !existsSync(SWEEP_ART) }, () => {
  assert.notEqual(MAINNET_DEPLOYMENT.observedRuntimeCodehash, PINNED_RUNTIME_CODEHASHES.StealthSweep7702);
  assert.match(MAINNET_DEPLOYMENT.address, /^0x[0-9a-fA-F]{40}$/);
  assert.match(MAINNET_DEPLOYMENT.deployTx, /^0x[0-9a-f]{64}$/);
  const code = JSON.parse(readFileSync(SWEEP_ART, "utf8")).deployedBytecode.object as Hex;
  const n = MAINNET_DEPLOYMENT.metadataTailBytes;
  assert.match(code.slice(-(n * 2)), /^a2646970667358221220[0-9a-f]{64}64736f6c6343[0-9a-f]{6}0033$/);
  assert.equal(runtimeCodeHash(`0x${code.slice(2, -(n * 2))}` as Hex), MAINNET_DEPLOYMENT.strippedRuntimeCodehash);
});

test("mainnet deployment pin: guard does not accept the live hash unless the caller pins it", async () => {
  const k = MAINNET_DEPLOYMENT.address.toLowerCase();
  const fake = "0x6080" as Hex;
  await refuses(assertSelfDelegateSafe(MAINNET_DEPLOYMENT.address, { ...codeMap({ [k]: fake }), pinnedCodeHashes: [PINNED_RUNTIME_CODEHASHES.StealthSweep7702] }), "unpinned-codehash");
});

test("mainnet deployment pin: live runtime codehash is pinned beside the local build hash", () => {
  assert.equal(
    PINNED_RUNTIME_CODEHASHES.StealthSweep7702Mainnet,
    "0xbb67a3ebd3c17272e0a7a07a7edb19beac79032cfa114e0037137a51d7d95fad",
  );
  assert.equal(PINNED_RUNTIME_CODEHASHES.StealthSweep7702Mainnet, MAINNET_DEPLOYMENT.observedRuntimeCodehash);
  assert.notEqual(PINNED_RUNTIME_CODEHASHES.StealthSweep7702Mainnet, PINNED_RUNTIME_CODEHASHES.StealthSweep7702);
  const pins = Object.values(PINNED_RUNTIME_CODEHASHES);
  assert.ok(pins.includes(PINNED_RUNTIME_CODEHASHES.StealthSweep7702));
  assert.ok(pins.includes(PINNED_RUNTIME_CODEHASHES.StealthSweep7702Mainnet));
});
