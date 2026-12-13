import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildVectors, D0, D1, D2 } from "../scripts/export-7851-vectors.ts";
import { runTx, indicator } from "../src/eip7851Model.ts";
import { validate } from "../src/miniSchema.ts";

const here = dirname(fileURLToPath(import.meta.url));
const vecDir = join(here, "../../vectors/eip-7851");
const committed = readFileSync(join(vecDir, "cases.json"), "utf8");
const schema = JSON.parse(readFileSync(join(vecDir, "schema.json"), "utf8"));
const V = JSON.parse(committed).cases;

test("7851 vectors: exporter is byte-identical across two separate runs and equals the committed file", () => {
  const outs = [0, 1].map(() => {
    const d = mkdtempSync(join(tmpdir(), "v7851-"));
    execFileSync(process.execPath, ["--import", "tsx", join(here, "../scripts/export-7851-vectors.ts"), d], { cwd: join(here, "..") });
    return readFileSync(join(d, "cases.json"), "utf8");
  });
  assert.equal(outs[0], outs[1]);
  assert.equal(outs[0], committed, "re-run npm run vectors:7851");
  assert.equal(buildVectors(), committed);
});

test("7851 vectors: validate against schema.json, and the validator rejects a broken case", () => {
  assert.deepEqual(validate(schema, JSON.parse(committed)), []);
  const bad = JSON.parse(committed);
  bad.cases.c1_basic_ef0100_to_ef0101.expected.attempts[0].gas = 9000;
  bad.cases.c1_basic_ef0100_to_ef0101.tx.body[0].op = "call";
  assert.ok(validate(schema, bad).length >= 2);
});

test("case 3: intermediate frame revert discards only that frame's pending indicator", () => {
  assert.equal(V.c3a_siblingFrameRevert_keepsEarlierPending.expected.finalCode, indicator("ef0101", D1));
  assert.equal(V.c3b_intermediateRevert_discardsInnerPending.expected.written, false);
  assert.equal(V.c3b_intermediateRevert_discardsInnerPending.expected.finalCode, indicator("ef0100", D0));
  assert.equal(V.c3c_innerHaltCaught_keepsPending.expected.finalCode, indicator("ef0101", D1));
  for (const c of Object.values<any>(V)) assert.equal(c.expected.observedCodeDuringTx, c.pre.code, "no observer sees a pending indicator");
});

test("case 4: two SETSELFDELEGATE, last wins, single final 0xef0101||D, gas vs pending", () => {
  const a = V.c4a_twoSetSelfDelegate_lastWins.expected;
  assert.equal(a.finalCode, indicator("ef0101", D2));
  assert.deepEqual(a.attempts.map((x: any) => x.gas), [9100, 9100]);
  assert.deepEqual(V.c4b_sameIndicatorTwice_accessGasOnly.expected.attempts.map((x: any) => x.gas), [9100, 100]);
  assert.deepEqual(V.c4c_backToCode_stillChargedVsPending.expected.attempts.map((x: any) => x.gas), [9100, 9100]);
  assert.equal(V.c4c_backToCode_stillChargedVsPending.expected.finalCode, indicator("ef0101", D1));
  assert.equal(V.c4d_sameDelegateFromEf0100_isWrite.expected.totalGas, 9100);
  assert.equal(V.c4d_sameDelegateFromEf0100_isWrite.expected.ecdsaDisabled, true);
  assert.equal(V.c4e_secondOpSameFrameNotExecuted.expected.attempts.length, 1);
  assert.equal(V.c4e_secondOpSameFrameNotExecuted.expected.finalCode, indicator("ef0101", D1));
  // already ef0101||D1 and recording D1 with nothing pending: access gas only
  assert.deepEqual(runTx(indicator("ef0101", D1), [{ op: "setSelfDelegate", delegate: D1 }]).attempts.map((x) => x.gas), [100]);
});

test("case 5: regular contract, empty account, zero delegate, static, unknown version all halt, code unchanged", () => {
  const want: Record<string, string> = {
    c5a_regularContract_halts: "notDelegationIndicator", c5b_emptyAccount_halts: "notDelegationIndicator",
    c5c_zeroDelegate_halts: "zeroDelegate", c5d_staticContext_halts: "staticContext", c5e_unknownIndicatorVersion_halts: "notDelegationIndicator",
  };
  for (const [id, reason] of Object.entries(want)) {
    const x = V[id].expected;
    assert.equal(x.topLevel, "halt", id);
    assert.equal(x.attempts[0].haltReason, reason, id);
    assert.equal(x.finalCode, V[id].pre.code, id);
    assert.equal(x.written, false, id);
  }
});
