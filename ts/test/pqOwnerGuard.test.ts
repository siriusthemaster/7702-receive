import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Address, Hex } from "viem";
import { assertPqOwnerUnset, PqOwnerCheckError, PQ_OWNER_SELECTORS } from "../src/pqOwnerGuard.js";

const A = "0x2222222222222222222222222222222222222222" as Address;
const ZERO = ("0x" + "0".repeat(64)) as Hex;
const word = (n: bigint) => ("0x" + n.toString(16).padStart(64, "0")) as Hex;

function fake(owner: Hex, nonce: Hex) {
  const seen: string[] = [];
  const call = async (_to: Address, data: Hex) => {
    seen.push(data);
    return data === PQ_OWNER_SELECTORS.pqOwner ? owner : nonce;
  };
  return { call, seen };
}

async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof PqOwnerCheckError);
    return (e as PqOwnerCheckError).reason;
  }
  return "no-error";
}

test("fresh account: pqOwner 0 and nonce 0 pass", async () => {
  const f = fake(ZERO, ZERO);
  const r = await assertPqOwnerUnset(A, { call: f.call });
  assert.equal(r.nonce, 0n);
  assert.deepEqual(f.seen, [PQ_OWNER_SELECTORS.pqOwner, PQ_OWNER_SELECTORS.nonce]);
});

test("owner already set (or planted in the owner slot): refused", async () => {
  assert.equal(await reason(assertPqOwnerUnset(A, { call: fake(word(0xabcn), ZERO).call })), "owner-already-set");
});

test("nonce not zero: refused by default, allowed when requireZeroNonce is false", async () => {
  assert.equal(await reason(assertPqOwnerUnset(A, { call: fake(ZERO, word(1n)).call })), "nonce-not-zero");
  const r = await assertPqOwnerUnset(A, { call: fake(ZERO, word(1n)).call, requireZeroNonce: false });
  assert.equal(r.nonce, 1n);
});

test("not delegated or malformed return: refused, never read as zero", async () => {
  assert.equal(await reason(assertPqOwnerUnset(A, { call: fake("0x" as Hex, ZERO).call })), "not-delegated");
  assert.equal(await reason(assertPqOwnerUnset(A, { call: fake("0x00" as Hex, ZERO).call })), "bad-return");
  assert.equal(await reason(assertPqOwnerUnset("0x1234", { call: fake(ZERO, ZERO).call })), "bad-account");
});

test("selectors match the compiled LeanSphincsOwner7702", { skip: !existsSync("../contracts/out/LeanSphincsOwner7702.sol") }, () => {
  const out = execFileSync("forge", ["inspect", "LeanSphincsOwner7702", "methodIdentifiers"], {
    cwd: "../contracts",
    encoding: "utf8",
    env: { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH}` },
  });
  assert.match(out, new RegExp(`pqOwner\\(\\)\\s*\\|\\s*${PQ_OWNER_SELECTORS.pqOwner.slice(2)}`));
  assert.match(out, new RegExp(`nonce\\(\\)\\s*\\|\\s*${PQ_OWNER_SELECTORS.nonce.slice(2)}`));
});
