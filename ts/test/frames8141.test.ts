import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { encodeFunctionData, type Address, type Hex } from "viem";
import {
  APPROVE_EXECUTION_AND_PAYMENT,
  APPROVE_PAYMENT,
  ATOMIC_BATCH_FLAG,
  buildCombinedSweepFrames,
  buildSplitSweepFrames,
  checkFramesStatic,
  frameTxHashes,
  FrameTxInvalid,
  MODE,
  runApprovals,
  sponsorVerify,
  type SponsorPolicy,
} from "../src/frames8141.js";

const SENDER = "0x1111111111111111111111111111111111111111" as Address;
const SPONSOR = "0x2222222222222222222222222222222222222222" as Address;
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const SWEEP = "0x3333333333333333333333333333333333333333" as Address;
const policy: SponsorPolicy = { sponsor: SPONSOR, feeToken: USDC, minFee: 150_000n };
const input = { sender: SENDER, sponsor: SPONSOR, feeToken: USDC, fee: 200_000n, sweepTarget: SWEEP, sweepData: "0xdeadbeef" as Hex };
const rule = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof FrameTxInvalid) return e.rule;
    throw e;
  }
  return "ok";
};

test("split layout: VERIFY approve + later SENDER fee frame is valid on master and under PR 12907", () => {
  const frames = buildSplitSweepFrames(input);
  for (const rules of ["master", "pr12907"] as const) {
    const r = runApprovals(SENDER, frames, rules, policy);
    assert.equal(r.payerFrame, 2);
    assert.equal(r.payer, SPONSOR);
  }
  assert.deepEqual(frames.map((f) => f.mode), [MODE.PROOF, MODE.VERIFY, MODE.VERIFY, MODE.SENDER, MODE.SENDER]);
});

test("combined layout (fee pulled and payment approved in one DEFAULT frame) is valid on master, invalid under PR 12907", () => {
  const frames = buildCombinedSweepFrames(input);
  assert.equal(rule(() => checkFramesStatic(SENDER, frames, "master")), "ok");
  assert.equal(rule(() => runApprovals(SENDER, frames, "master", policy)), "ok");
  assert.equal(rule(() => checkFramesStatic(SENDER, frames, "pr12907")), "approve-only-verify");
});

test("SENDER frame carrying approval scope is invalid under PR 12907", () => {
  const frames = buildSplitSweepFrames(input);
  frames[1] = { ...frames[1]!, mode: MODE.SENDER, flags: APPROVE_EXECUTION_AND_PAYMENT };
  assert.equal(rule(() => checkFramesStatic(SENDER, frames, "pr12907")), "approve-only-verify");
});

test("sponsor refuses: fee below quote, fee to someone else, wrong token, fee inside an atomic batch, no sender approval first", () => {
  const ok = buildSplitSweepFrames(input);
  assert.equal(sponsorVerify(ok, 2, policy).approve, true);
  const low = buildSplitSweepFrames({ ...input, fee: 149_999n });
  assert.deepEqual(sponsorVerify(low, 2, policy), { approve: false, reason: "fee below quote" });
  const elsewhere = buildSplitSweepFrames(input);
  elsewhere[3] = { ...elsewhere[3]!, data: encodeFunctionData({ abi: [{ type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] }], functionName: "transfer", args: [SWEEP, 200_000n] }) };
  assert.equal(sponsorVerify(elsewhere, 2, policy).approve, false);
  const token = buildSplitSweepFrames({ ...input, feeToken: SWEEP });
  assert.equal(sponsorVerify(token, 2, policy).approve, false);
  const batched = buildSplitSweepFrames(input);
  batched[3] = { ...batched[3]!, flags: ATOMIC_BATCH_FLAG };
  assert.deepEqual(sponsorVerify(batched, 2, policy), { approve: false, reason: "fee frame inside an atomic batch" });
  const swapped = buildSplitSweepFrames(input);
  [swapped[1], swapped[2]] = [swapped[2]!, swapped[1]!];
  assert.equal(rule(() => runApprovals(SENDER, swapped, "pr12907", policy)), "payment-before-execution");
});

test("the sponsor frame approves PAYMENT only; a VERIFY frame for the sponsor with APPROVE_EXECUTION is invalid statically", () => {
  const frames = buildSplitSweepFrames(input);
  frames[2] = { ...frames[2]!, flags: APPROVE_EXECUTION_AND_PAYMENT };
  assert.equal(rule(() => checkFramesStatic(SENDER, frames, "pr12907")), "approve-execution-target");
  assert.equal(frames[2]!.flags & APPROVE_PAYMENT, APPROVE_PAYMENT);
});

// PR 12882 vectors, copied unchanged from soispoke/EIPs@74a131cd assets/eip-8141/transaction-hash-vectors.json
type Vec = { name: string; rawTransaction: Hex; signingPreimage?: Hex; sigHash?: Hex; txHash?: Hex; payloadHash?: Hex; validTransaction?: boolean };
const vectors = JSON.parse(readFileSync(new URL("./vectors/eip8141-tx-hash-pr12882.json", import.meta.url), "utf8")) as Vec[];

for (const v of vectors) {
  test(`PR 12882 vector ${v.name}`, () => {
    if (v.name === "elided-flag-set") {
      assert.equal(rule(() => frameTxHashes(v.rawTransaction)), "elided-flag");
      assert.equal(frameTxHashes(v.rawTransaction, { projection: true }).payloadHash, v.payloadHash);
      return;
    }
    const h = frameTxHashes(v.rawTransaction, { projection: v.validTransaction === false });
    if (v.signingPreimage) assert.equal(h.signingPreimage, v.signingPreimage);
    assert.equal(h.sigHash, v.sigHash);
    assert.equal(h.txHash, v.txHash);
    if (v.payloadHash) assert.equal(h.payloadHash, v.payloadHash);
  });
}

test("PR 12882: replacing a proof with one of the same length keeps sigHash and txHash, changes payloadHash", () => {
  const by = Object.fromEntries(vectors.map((v) => [v.name, v]));
  for (const n of ["replace-sighash-proof", "replace-explicit-proof", "mixed-stripped"]) {
    assert.equal(by[n]!.txHash, by["mixed"]!.txHash);
    assert.equal(by[n]!.sigHash, by["mixed"]!.sigHash);
  }
  assert.notEqual(by["replace-sighash-proof"]!.payloadHash, by["mixed"]!.payloadHash);
});

test("sweep sponsor vectors: another 65-byte proof keeps sigHash and txHash (PR 12882), payloadHash differs", () => {
  const sv = JSON.parse(readFileSync(new URL("./vectors/sweep-sponsor-8141.json", import.meta.url), "utf8")) as (Vec & { sigHash: Hex; txHash: Hex; payloadHash: Hex })[];
  for (const v of sv) {
    const h = frameTxHashes(v.rawTransaction);
    assert.equal(h.sigHash, v.sigHash);
    assert.equal(h.txHash, v.txHash);
    assert.equal(h.signingPreimage, v.signingPreimage);
  }
  assert.equal(sv[0]!.txHash, sv[1]!.txHash);
  assert.equal(sv[0]!.sigHash, sv[1]!.sigHash);
  assert.notEqual(sv[0]!.payloadHash, sv[1]!.payloadHash);
});
