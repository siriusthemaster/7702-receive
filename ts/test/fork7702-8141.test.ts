// D-106: EIP-7702 plus EIP-8141 gasless stealth receive on a local anvil mainnet fork (ts/e2e/fork7702-8141.ts).
// Needs a mainnet RPC to fork from (read only) and the forge build in contracts/out, so it runs only when FORK_URL is
// set and SKIP_LIVE is not. Example: FORK_URL=<mainnet rpc> npx tsx --test test/fork7702-8141.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { FORK_ARTIFACTS, LOCAL_CHAIN_ID, runFork7702x8141 } from "../e2e/fork7702-8141.js";

const forkUrl = process.env.FORK_URL;
const built = FORK_ARTIFACTS.every((p) => existsSync(new URL(`../../contracts/out/${p}`, import.meta.url)));
const skip = !forkUrl ? "FORK_URL not set" : process.env.SKIP_LIVE ? "SKIP_LIVE set" : !built ? "run forge build in contracts/ first" : false;

test("D-106 fork: empty stealth receives, sponsored 7702 sweep, three negatives revert", { skip, timeout: 180_000 }, async () => {
  const r = await runFork7702x8141({ port: 9600 + Math.floor(Math.random() * 300), forkUrl: forkUrl!, forkBlock: process.env.FORK_BLOCK });
  assert.equal(r.fork.localChainId, LOCAL_CHAIN_ID);

  // starts empty, receives, sweep is gasless for the stealth EOA and pays the sponsor
  assert.deepEqual([r.startedEmpty.eth, r.startedEmpty.usdc, r.startedEmpty.code, r.startedEmpty.nonce], [0n, 0n, undefined, 0]);
  assert.equal(r.received, 100_000_000n);
  assert.equal(r.after.stealthEth, 0n);
  assert.equal(r.after.stealthUsdc, 0n);
  assert.equal(r.after.receiverUsdc, r.received - r.fee);
  assert.equal(r.after.sponsorUsdcGain, r.fee);
  assert.ok(r.after.sponsorEthSpent > 0n);
  assert.match(r.after.stealthCode!, /^0xef0100/);
  assert.equal(r.after.stealthNonce, 1);

  // EIP-8141 split sponsor layout accepted by the local model; payer is the sponsor's VERIFY frame
  assert.equal(r.frame8141.accepted, true);
  assert.equal(r.frame8141.payerFrame, 2);
  assert.deepEqual(r.frame8141.frames, ["PROOF", "VERIFY", "VERIFY", "SENDER", "SENDER"]);
  assert.match(r.frame8141.anvilOn0x06, /^rejected/);

  const { replayedAuthorization: rep, wrongChainId: wc, changedDelegateCodeHash: ch } = r.negatives;
  assert.equal(rep.status, "reverted");
  assert.match(rep.revert, /^NotDelegated\(/);
  assert.equal(rep.fundsUntouched, true);
  assert.equal(rep.codeAfter, undefined);
  assert.equal(rep.nonceAfter, 2); // auth 0 (sweep) + auth 1 (clear); the replayed tuple did not bump it

  assert.equal(wc.status, "reverted");
  assert.match(wc.revert, /^NotDelegated\(/);
  assert.equal(wc.fundsUntouched, true);
  assert.equal(wc.codeAfter, undefined);
  assert.equal(wc.nonceAfter, 0);
  assert.equal(wc.controlSweepOk, true);

  assert.equal(ch.status, "reverted");
  assert.match(ch.revert, /^DelegateCodeHashMismatch\(/);
  assert.equal(ch.pinnedAtSign, true);
  assert.ok(ch.revert.toLowerCase().includes(ch.codehashAfter.slice(2)));
  assert.equal(ch.fundsUntouched, true);
  assert.match(ch.codeAfter!, /^0xef0100/); // the authorization applied even though execution reverted

  const paths = r.gas.map((g) => g.path);
  for (const p of ["receive_usdc_transfer", "sponsored_sweep_type4_with_authorization", "negative_replayed_authorization", "negative_wrong_chain_id", "negative_changed_delegate_codehash"]) {
    assert.ok(paths.includes(p), `gas row ${p}`);
  }
});
