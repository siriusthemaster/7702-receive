import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { encodeAbiParameters, encodeEventTopics, getAddress, toHex, type Address, type Hex } from "viem";
import { announcementEvent } from "../src/receive.js";
import { deriveStealthAddress, generateStealthKeys } from "../src/stealth.js";
import type { SponsorPolicy } from "../src/frames8141.js";
import { FlowStatus, RANK, STATES, type FlowEntry, type FlowKind, type FlowState, type StuckSource, type Transition } from "../src/flowStatus.js";
import { LocalFrameSink, startSweepWatcher, type Head } from "../src/watch8141.js";

/** Run `fn` with every timer entry point replaced by a thrower, so any scheduling inside it fails the test. */
function noTimers<T>(fn: () => T): T {
  const g = globalThis as Record<string, unknown>;
  const names = ["setTimeout", "setInterval", "setImmediate"] as const;
  const saved = names.map((n) => g[n]);
  for (const n of names) g[n] = () => assert.fail(`${n} called: stuck detection must not schedule timers`);
  try {
    return fn();
  } finally {
    names.forEach((n, i) => (g[n] = saved[i]));
  }
}

const why = (t: Transition) => (t.applied ? "applied" : t.reason);
const rankIncreasing = (h: FlowState[]) => h.every((s, i) => i === 0 || RANK[s] > RANK[h[i - 1]!]);

test("forward only: regression, same state and anything after a terminal state are ignored", () => {
  noTimers(() => {
    const s = new FlowStatus({ stuckAfter: 10 });
    assert.equal(s.advance("relay", "r1", "requested", 0).applied, true);
    assert.equal(s.advance("relay", "r1", "submitted", 1).applied, true);
    assert.equal(s.advance("relay", "r1", "included", 2).applied, true);
    assert.deepEqual(s.advance("relay", "r1", "submitted", 3), { applied: false, from: "included", to: "submitted", reason: "regression" });
    assert.deepEqual(s.advance("relay", "r1", "seen", 3), { applied: false, from: "included", to: "seen", reason: "regression" });
    assert.deepEqual(s.advance("relay", "r1", "stuck", 3), { applied: false, from: "included", to: "stuck", reason: "regression" });
    assert.deepEqual(s.advance("relay", "r1", "included", 3), { applied: false, from: "included", to: "included", reason: "same" });
    assert.equal(s.advance("relay", "r1", "done", 4).applied, true);
    for (const to of STATES) assert.equal(s.advance("relay", "r1", to, 5).applied, false);
    assert.equal(s.get("relay", "r1")!.state, "done");
    assert.equal(s.get("relay", "r1")!.since, 4);
    assert.deepEqual(s.get("relay", "r1")!.history, ["requested", "submitted", "included", "done"]);
    // done and failed are both terminal: neither replaces the other
    s.advance("withdraw", "w1", "submitted", 0);
    s.advance("withdraw", "w1", "failed", 1, "reverted");
    assert.equal(why(s.advance("withdraw", "w1", "done", 2)), "terminal");
    assert.equal(s.line("withdraw", "w1"), "withdraw w1: failed since 1 (reverted)");
  });
});

test("forward only: 5000 random events over relay, withdraw and sweep never move any line backwards", () => {
  noTimers(() => {
    let seed = 0x105;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) % n);
    const s = new FlowStatus({ stuckAfter: 7 });
    const kinds: FlowKind[] = ["relay", "withdraw", "sweep"];
    const last = new Map<string, number>();
    for (let t = 0; t < 5000; t++) {
      const kind = kinds[rnd(3)]!;
      const id = `0x${rnd(12).toString(16)}`;
      const ev = rnd(6);
      if (ev === 0) s.onRequest(kind, id, t);
      else if (ev === 1) s.onReceiptTimeout(kind, id, t);
      else if (ev === 2) s.onHealthRead({ ok: rnd(4) !== 0 }, t);
      else if (ev === 3) s.onTick(t);
      else s.advance(kind, id, STATES[rnd(STATES.length)]!, t);
      for (const e of s.all()) {
        const k = `${e.kind}:${e.id}`;
        assert.ok(RANK[e.state] >= (last.get(k) ?? -1), `${k} went back to ${e.state}`);
        last.set(k, RANK[e.state]);
        assert.ok(rankIncreasing(e.history), `${k} history ${e.history.join(">")}`);
      }
    }
    assert.ok(s.all().some((e) => e.history.includes("stuck")));
  });
});

/** Two waiting items; the old one must turn stuck on the event, the fresh one must not. */
function stuckFixture() {
  const seen: [string, StuckSource][] = [];
  const s = new FlowStatus({ stuckAfter: 100, onStuck: (e: FlowEntry, src) => seen.push([`${e.kind}:${e.id}`, src]) });
  s.advance("relay", "old", "submitted", 0, "0xaaa");
  s.advance("withdraw", "fresh", "requested", 950);
  s.advance("sweep", "landed", "included", 0);
  return { s, seen };
}

const stuckCases: [StuckSource, (s: FlowStatus) => FlowEntry[]][] = [
  ["request", (s) => s.onRequest("sweep", "new", 1000)],
  ["receipt-timeout", (s) => s.onReceiptTimeout("withdraw", "unknown", 1000)],
  ["health", (s) => s.onHealthRead({ ok: true }, 1000)],
  ["tick", (s) => s.onTick(1000)],
];

for (const [source, fire] of stuckCases) {
  test(`stuck detection on the existing "${source}" event, no timer`, () => {
    noTimers(() => {
      const { s, seen } = stuckFixture();
      // nothing happens between events: no event, no check
      assert.equal(s.get("relay", "old")!.state, "submitted");
      const out = fire(s);
      assert.deepEqual(out.map((e) => e.id), ["old"]);
      assert.deepEqual(seen, [["relay:old", source]]);
      assert.equal(s.get("relay", "old")!.state, "stuck");
      assert.equal(s.get("withdraw", "fresh")!.state, "requested");
      assert.equal(s.get("sweep", "landed")!.state, "included");
      assert.match(s.line("relay", "old"), /^relay old: stuck since 1000 \(no progress since 0/);
      // stuck is not terminal: inclusion still moves forward, a late "submitted" does not move back
      assert.equal(why(s.advance("relay", "old", "submitted", 1001)), "regression");
      assert.equal(s.advance("relay", "old", "included", 1002).applied, true);
      // a second event does not re-report it
      assert.deepEqual(fire(s).map((e) => e.id), []);
    });
  });
}

test("stuck detection: below the threshold nothing turns stuck; receipt timeout and unhealthy read mark at once", () => {
  noTimers(() => {
    const { s } = stuckFixture();
    assert.deepEqual(s.onTick(99).map((e) => e.id), []);
    assert.deepEqual(s.onHealthRead({ ok: true }, 99).map((e) => e.id), []);
    assert.deepEqual(s.onReceiptTimeout("withdraw", "fresh", 960).map((e) => e.id), ["fresh", "old"]);
    assert.equal(s.get("withdraw", "fresh")!.note, "receipt timeout");
    const t = new FlowStatus({ stuckAfter: 1_000_000 });
    t.advance("relay", "a", "submitted", 0);
    t.advance("relay", "b", "done", 0);
    assert.deepEqual(t.onHealthRead({ ok: false }, 1).map((e) => e.id), ["a"]);
    assert.equal(t.get("relay", "b")!.state, "done");
    assert.equal(t.line(), "relay a: stuck since 1 (health read not ok) | relay b: done since 0");
  });
});

test("no timer or cron in the status module or the sweep watcher (source scan)", () => {
  for (const f of ["../src/flowStatus.ts", "../src/watch8141.ts"]) {
    const code = readFileSync(new URL(f, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.doesNotMatch(code, /\b(setTimeout|setInterval|setImmediate|cron|node:timers)\b/, f);
  }
});

const TOKEN = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const SPONSOR = "0x2222222222222222222222222222222222222222" as Address;
const RECEIVER = "0x4444444444444444444444444444444444444444" as Address;
const ANN = "0x55649E01B5Df198D18D95b5cc5051630cfD45564" as Address;
const policy: SponsorPolicy = { sponsor: SPONSOR, feeToken: TOKEN, minFee: 150_000n };

function annLog(p: ReturnType<typeof deriveStealthAddress>) {
  const topics = encodeEventTopics({ abi: [announcementEvent], eventName: "Announcement", args: { schemeId: 1n, stealthAddress: p.stealthAddress as Address, caller: RECEIVER } });
  const data = encodeAbiParameters([{ type: "bytes" }, { type: "bytes" }], [p.ephemeralPublicKey, toHex(p.viewTag, { size: 1 })]);
  return { topics: topics as Hex[], data };
}

test("sweep watcher: status line goes seen, requested, submitted, then stuck on a later head; a skipped sweep is failed", async () => {
  const keys = generateStealthKeys();
  const rich = deriveStealthAddress(keys.metaAddress);
  const poor = deriveStealthAddress(keys.metaAddress);
  const logsByHead = new Map<Hex, ReturnType<typeof annLog>[]>();
  const balances = new Map<string, bigint>([
    [getAddress(rich.stealthAddress), 10_000_000n],
    [getAddress(poor.stealthAddress), 1n],
  ]);
  let push!: (h: Head) => void;
  const rpc = {
    async request<T>(method: string, params: unknown[] = []): Promise<T> {
      if (method === "eth_chainId") return "0x7a69" as T;
      if (method === "eth_getLogs") return (logsByHead.get((params[0] as { blockHash: Hex }).blockHash) ?? []) as T;
      if (method === "eth_call") {
        const data = (params[0] as { data: Hex }).data;
        const who = getAddress(`0x${data.slice(-40)}`);
        return toHex(balances.get(who) ?? 0n, { size: 32 }) as T;
      }
      if (method === "eth_getTransactionCount") return "0x0" as T;
      throw new Error(`unexpected ${method}`);
    },
    async subscribeNewHeads(cb: (h: Head) => void) {
      push = cb;
      return async () => undefined;
    },
  };
  const stuck: [string, StuckSource][] = [];
  const status = new FlowStatus({ stuckAfter: 2, onStuck: (e, src) => stuck.push([e.id, src]) });
  const sink = new LocalFrameSink(31337n, policy);
  const w = await startSweepWatcher({ rpc, keys, announcer: ANN, token: TOKEN, receiver: RECEIVER, sponsor: SPONSOR, fee: 150_000n, submit: sink.submit, status });
  const h = (n: number) => ({ number: BigInt(n), hash: toHex(n, { size: 32 }) });
  logsByHead.set(h(2).hash, [annLog(rich), annLog(poor)]);
  for (const n of [1, 2, 3]) push(h(n));
  await w.idle();
  const r = status.get("sweep", getAddress(rich.stealthAddress))!;
  assert.deepEqual(r.history, ["seen", "requested", "submitted"]);
  assert.equal(r.since, 2);
  assert.equal(r.note, sink.accepted[0]!.txHash);
  assert.deepEqual(status.get("sweep", getAddress(poor.stealthAddress))!.history, ["seen", "failed"]);
  assert.deepEqual(stuck, []);
  push(h(4)); // the existing newHeads loop is the only thing that runs the check
  await w.stop();
  assert.deepEqual(stuck, [[getAddress(rich.stealthAddress), "tick"]]);
  assert.deepEqual(r.history, ["seen", "requested", "submitted", "stuck"]);
  assert.ok(rankIncreasing(r.history));
});
