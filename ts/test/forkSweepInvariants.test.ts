// D-113: 7702-receive plus eph-relay v2.1 mainnet-fork sweep invariants (ts/e2e/forkSweepInvariants.ts).
// The fork test needs a mainnet RPC to fork from (read only) and the forge build in contracts/out. When it cannot run
// it is reported as SKIPPED with a banner on stderr, never as a pass; with REQUIRE_FORK=1 it FAILS instead.
// Example: FORK_URL=<mainnet rpc> REQUIRE_FORK=1 npx tsx --test test/forkSweepInvariants.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { forkGate, gateBanner, runForkSweepInvariants, type RpcProbe } from "../e2e/forkSweepInvariants.js";

// ------------------------------------------------------------------ gate: deterministic, runs everywhere (also CI)
const okProbe: RpcProbe = async () => ({ ok: true });
const downProbe: RpcProbe = async () => ({ ok: false, reason: "fork RPC unavailable: HTTP 503" });
const built = () => true;

test("D-113 gate: no FORK_URL skips with a reason, REQUIRE_FORK=1 turns it into a failure", async () => {
  assert.deepEqual(await forkGate({}, okProbe, built), { run: false, mode: "skip", reason: "FORK_URL is not set" });
  assert.deepEqual(await forkGate({ REQUIRE_FORK: "1" }, okProbe, built), { run: false, mode: "fail", reason: "FORK_URL is not set" });
  assert.equal((await forkGate({ FORK_URL: "x", SKIP_LIVE: "1" }, okProbe, built)).run, false);
});

test("D-113 gate: an unreachable fork RPC skips loudly and never runs", async () => {
  const g = await forkGate({ FORK_URL: "http://127.0.0.1:1" }, downProbe, built);
  assert.equal(g.run, false);
  if (g.run) return;
  assert.equal(g.mode, "skip");
  assert.match(g.reason, /unavailable/);
  const b = gateBanner(g);
  assert.match(b, /SKIPPED, NOT PASSED/);
  assert.match(b, /No ETH, USDT, USDC or DAI fork invariant was checked/);
  assert.ok(!b.includes("127.0.0.1:1"), "banner must not echo the RPC URL");
  const f = await forkGate({ FORK_URL: "x", REQUIRE_FORK: "1" }, downProbe, built);
  assert.equal(!f.run && f.mode, "fail");
});

test("D-113 gate: missing forge artifacts skip, a healthy RPC runs", async () => {
  const g = await forkGate({ FORK_URL: "x" }, okProbe, () => false);
  assert.equal(!g.run && g.mode, "skip");
  assert.deepEqual(await forkGate({ FORK_URL: "x" }, okProbe, built), { run: true, forkUrl: "x" });
});

test("D-113 gate: the real probe reports a dead RPC as unavailable without echoing its URL", async () => {
  const { probeForkRpc } = await import("../e2e/forkSweepInvariants.js");
  const r = await probeForkRpc("http://127.0.0.1:1/secret-path");
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.match(r.reason, /^fork RPC unavailable/);
    assert.ok(!r.reason.includes("secret-path"));
  }
});

// ------------------------------------------------------------------ fork run
const gate = await forkGate({ FORK_URL: process.env.FORK_URL, SKIP_LIVE: process.env.SKIP_LIVE, REQUIRE_FORK: process.env.REQUIRE_FORK });
if (!gate.run) console.error(gateBanner(gate));
const skip = gate.run ? false : gate.mode === "skip" ? `SKIPPED, NOT PASSED: ${gate.reason}` : false;

test("D-113 fork: 0 wei funding trace, fee cap, replay and USDT/USDC/DAI on 7702-receive and eph-relay v2.1", { skip, timeout: 540_000 }, async () => {
  if (!gate.run) assert.fail(`REQUIRE_FORK=1 but the fork cannot run: ${gate.reason}`);
  const r = await runForkSweepInvariants({ port: 9700 + Math.floor(Math.random() * 190), forkUrl: gate.forkUrl, forkBlock: process.env.FORK_BLOCK });
  assert.equal(r.fork.localChainId, 31337);
  assert.ok(r.fork.maxFeeBps > 0n && r.fork.maxFeeBps <= 10_000n);
  assert.equal(r.ephRelayWiring.digestMatchesOnChain, true, "client EIP-712 digest equals forwarder.hashWithdrawal");

  // non-standard ERC-20 behaviour, read from the forked mainnet tokens
  assert.equal(r.erc20ReturnData.USDT.transferReturn, "0x", "USDT transfer returns no data");
  const TRUE = `0x${"0".repeat(63)}1`;
  assert.equal(r.erc20ReturnData.USDC.transferReturn, TRUE);
  assert.equal(r.erc20ReturnData.DAI.transferReturn, TRUE);
  assert.deepEqual([r.erc20ReturnData.USDT.decimals, r.erc20ReturnData.USDC.decimals, r.erc20ReturnData.DAI.decimals], [6, 6, 18]);

  const want = ["7702-receive ETH", "7702-receive USDT", "7702-receive USDC", "7702-receive DAI", "eph-relay-v2.1 USDT", "eph-relay-v2.1 USDC", "eph-relay-v2.1 DAI"];
  assert.deepEqual(r.cases.map((c) => `${c.path} ${c.asset}`), want);
  for (const c of r.cases) {
    const id = `${c.path} ${c.asset}`;
    assert.equal(c.startedEmpty, true, `${id} starts empty`);
    // sweep empties the address and splits the amount exactly
    assert.equal(c.after.stealthEth, 0n, `${id} ends with 0 wei`);
    assert.equal(c.after.stealthAsset, 0n, `${id} ends with 0 of the asset`);
    assert.equal(c.after.recipientGain, c.amount - c.fee, `${id} recipient gets amount minus fee`);
    assert.equal(c.after.submitterAssetGain, c.fee, `${id} submitter gets exactly the fee`);
    assert.equal(c.after.stealthNonce, 1, `${id} nonce moved only by the authorization`);
    assert.match(c.after.stealthCode!, /^0xef0100/);
    // fee cap
    assert.ok(c.feeCap.length >= 1);
    for (const n of c.feeCap) {
      assert.equal(n.status, "reverted", `${id} fee cap negative reverts`);
      assert.equal(n.fundsUntouched, true, `${id} fee cap negative moves nothing`);
      assert.equal(n.revert, c.path === "7702-receive" ? "BadSignature()" : "FeeTooHigh()", id);
    }
    if (c.path === "eph-relay-v2.1") {
      assert.equal(c.feeCap.length, 2, `${id} checks maxFee and MAX_FEE_BPS`);
      assert.ok(c.fee <= (c.amount * r.fork.maxFeeBps) / 10_000n, `${id} fee taken is under the protocol cap`);
    }
    // replay
    assert.equal(c.replay.status, "reverted", `${id} replay reverts`);
    assert.equal(c.replay.revert, c.path === "7702-receive" ? "BadNonce()" : "AlreadyExecuted()", id);
    assert.equal(c.replay.fundsUntouched, true, `${id} replay leaves the refill in place`);
  }

  // 0 wei funding trace on every stealth address, over every block of the fork run
  assert.equal(r.funding.length, want.length);
  const payer = r.funding.find((f) => f.asset === "ETH")!.inboundEth[0]?.from;
  for (const f of r.funding) {
    const id = `${f.path} ${f.asset}`;
    assert.ok(f.blocksChecked > 1 && f.txsTraced > 0, `${id} trace covered the run`);
    assert.equal(f.txsFromStealth, 0, `${id} never sends a transaction`);
    if (f.asset === "ETH") {
      const c = r.cases.find((x) => x.stealth === f.stealth)!;
      assert.deepEqual(f.inboundEth.map((x) => x.value), [c.amount, c.amount / 10n], "ETH stealth gets only the two payments");
      assert.ok(f.inboundEth.every((x) => x.from === payer), "ETH comes only from the payer");
      assert.equal(f.maxEthBalanceSeen, c.amount);
    } else {
      assert.deepEqual(f.inboundEth, [], `${id} receives 0 wei from anyone`);
      assert.equal(f.maxEthBalanceSeen, 0n, `${id} holds 0 wei at every block`);
    }
  }
});
