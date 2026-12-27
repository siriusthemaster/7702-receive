/**
 * One status line per relay, withdraw or sweep (task D-105, the z0r0z/tacit status rule).
 *
 * 1. Forward only. Every flow item has one state. A transition is applied only if the target ranks above the
 *    current state; an equal or lower target is ignored and reported back as `ignored`, so a late or duplicated
 *    event (an old "submitted" arriving after "included") can never move the line backwards. Terminal states
 *    (`done`, `failed`) accept nothing.
 * 2. Stuck detection on existing events only. This module never calls setTimeout, setInterval or any scheduler.
 *    Stuck checks run inside the handlers for events the flows already produce: a new request (`onRequest`), a
 *    receipt wait that timed out (`onReceiptTimeout`), a relayer or node health read (`onHealthRead`) and a tick
 *    of an existing watcher loop such as the newHeads subscription in watch8141.ts (`onTick`). The clock is the
 *    `at` value carried by the event (block number or ms), never read from the wall clock here.
 */

export type FlowKind = "relay" | "withdraw" | "sweep";

export const STATES = ["seen", "requested", "submitted", "stuck", "included", "done", "failed"] as const;
export type FlowState = (typeof STATES)[number];

/** Rank of each state. `stuck` sits after `submitted` so inclusion still moves forward from it. */
export const RANK: Record<FlowState, number> = { seen: 0, requested: 1, submitted: 2, stuck: 3, included: 4, done: 5, failed: 5 };
const TERMINAL: ReadonlySet<FlowState> = new Set(["done", "failed"]);
/** States that can turn stuck when they have not moved for `stuckAfter`. */
const WAITING: ReadonlySet<FlowState> = new Set(["requested", "submitted"]);

export type FlowEntry = { kind: FlowKind; id: string; state: FlowState; since: number; note?: string; history: FlowState[] };

export type Transition = { applied: true; from: FlowState | null; to: FlowState } | { applied: false; from: FlowState; to: FlowState; reason: "regression" | "same" | "terminal" };

export type StuckSource = "request" | "receipt-timeout" | "health" | "tick";

export type FlowStatusConfig = {
  /** How long (in the unit of `at`) a waiting entry may stay unchanged before it is marked stuck. */
  stuckAfter: number;
  onStuck?: (e: FlowEntry, source: StuckSource) => void;
};

export class FlowStatus {
  private readonly entries = new Map<string, FlowEntry>();
  constructor(private readonly cfg: FlowStatusConfig) {
    if (!(cfg.stuckAfter > 0)) throw new Error("stuckAfter must be > 0");
  }

  private static key(kind: FlowKind, id: string): string {
    return `${kind}:${id.toLowerCase()}`;
  }

  get(kind: FlowKind, id: string): FlowEntry | undefined {
    return this.entries.get(FlowStatus.key(kind, id));
  }

  all(): FlowEntry[] {
    return [...this.entries.values()];
  }

  /** Move an item forward. Creates it on first sight. Never moves it back. */
  advance(kind: FlowKind, id: string, to: FlowState, at: number, note?: string): Transition {
    const k = FlowStatus.key(kind, id);
    const cur = this.entries.get(k);
    if (!cur) {
      this.entries.set(k, { kind, id, state: to, since: at, note, history: [to] });
      return { applied: true, from: null, to };
    }
    if (TERMINAL.has(cur.state)) return { applied: false, from: cur.state, to, reason: "terminal" };
    if (RANK[to] === RANK[cur.state]) return { applied: false, from: cur.state, to, reason: "same" };
    if (RANK[to] < RANK[cur.state]) return { applied: false, from: cur.state, to, reason: "regression" };
    const from = cur.state;
    cur.state = to;
    cur.since = at;
    cur.note = note;
    cur.history.push(to);
    return { applied: true, from, to };
  }

  /** Mark every waiting entry stuck whose state is older than `stuckAfter` at `at`. Returns the newly stuck. */
  private checkStuck(at: number, source: StuckSource): FlowEntry[] {
    const out: FlowEntry[] = [];
    for (const e of this.entries.values()) {
      if (!WAITING.has(e.state) || at - e.since < this.cfg.stuckAfter) continue;
      this.advance(e.kind, e.id, "stuck", at, `no progress since ${e.since} (${source})`);
      out.push(e);
      this.cfg.onStuck?.(e, source);
    }
    return out;
  }

  /** Event: a new relay, withdraw or sweep request was made. Records it, then checks the others. */
  onRequest(kind: FlowKind, id: string, at: number): FlowEntry[] {
    const stuck = this.checkStuck(at, "request");
    this.advance(kind, id, "requested", at);
    return stuck;
  }

  /** Event: a receipt wait gave up. That item is stuck now; the rest are checked as well. */
  onReceiptTimeout(kind: FlowKind, id: string, at: number): FlowEntry[] {
    const e = this.get(kind, id);
    const out: FlowEntry[] = [];
    if (e && this.advance(kind, id, "stuck", at, "receipt timeout").applied) {
      out.push(e);
      this.cfg.onStuck?.(e, "receipt-timeout");
    }
    return [...out, ...this.checkStuck(at, "receipt-timeout")];
  }

  /** Event: a health read of the relayer or node returned. Unhealthy marks every waiting item stuck at once. */
  onHealthRead(h: { ok: boolean }, at: number): FlowEntry[] {
    if (h.ok) return this.checkStuck(at, "health");
    const out: FlowEntry[] = [];
    for (const e of this.entries.values()) {
      if (!WAITING.has(e.state)) continue;
      this.advance(e.kind, e.id, "stuck", at, "health read not ok");
      out.push(e);
      this.cfg.onStuck?.(e, "health");
    }
    return out;
  }

  /** Event: one turn of an existing watcher loop (for example a newHeads head). */
  onTick(at: number): FlowEntry[] {
    return this.checkStuck(at, "tick");
  }

  /** The one status line for an item, or for all items joined by " | ". */
  line(kind?: FlowKind, id?: string): string {
    const fmt = (e: FlowEntry) => `${e.kind} ${e.id}: ${e.state} since ${e.since}${e.note ? ` (${e.note})` : ""}`;
    if (kind && id) {
      const e = this.get(kind, id);
      return e ? fmt(e) : `${kind} ${id}: unknown`;
    }
    return this.all().map(fmt).join(" | ");
  }
}
