// Author: Sirius (@siriusthemaster)
//
// Explorer client helpers: Blockscout first, Routescan on HTTP 403 or 429, plus an eth_getCode EOA check
// that keeps EIP-7702 delegated EOAs (code 0xef0100 || address) classified as EOAs.
//
// Telemetry keeps latency (a number, ms) and outcome (a closed code set) as separate fields. Events carry
// no URL, address, query string, header or body, so nothing sensitive can reach a sink.

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
  status: number;
  json: () => Promise<unknown>;
}>;

export type Provider = "blockscout" | "routescan" | "rpc";
export type OutcomeCode = "ok" | "http_403" | "http_429" | "http_other" | "network_error" | "bad_body";

export interface TelemetryEvent {
  provider: Provider;
  /** Wall-clock latency of the single attempt in milliseconds. */
  latencyMs: number;
  /** Closed-set result code. Never free text. */
  outcome: OutcomeCode;
}
export type TelemetrySink = (e: TelemetryEvent) => void;

const OUTCOMES: readonly OutcomeCode[] = ["ok", "http_403", "http_429", "http_other", "network_error", "bad_body"];
const PROVIDERS: readonly Provider[] = ["blockscout", "routescan", "rpc"];

function emit(sink: TelemetrySink | undefined, provider: Provider, started: number, outcome: OutcomeCode, now: () => number) {
  if (!sink) return;
  // Rebuild the event from whitelisted values only.
  if (!PROVIDERS.includes(provider) || !OUTCOMES.includes(outcome)) return;
  sink({ provider, latencyMs: Math.max(0, Math.round(now() - started)), outcome });
}

const outcomeOf = (status: number): OutcomeCode =>
  status >= 200 && status < 300 ? "ok" : status === 403 ? "http_403" : status === 429 ? "http_429" : "http_other";

export const shouldFallback = (status: number): boolean => status === 403 || status === 429;

export class ExplorerError extends Error {
  constructor(public readonly outcome: OutcomeCode, public readonly provider: Provider) {
    super(`explorer ${provider}: ${outcome}`);
    this.name = "ExplorerError";
  }
}

export interface FallbackOptions {
  fetch: FetchLike;
  /** Full Blockscout URL for this request. */
  blockscoutUrl: string;
  /** Equivalent Routescan URL, used only after Blockscout answers 403 or 429. */
  routescanUrl: string;
  telemetry?: TelemetrySink;
  now?: () => number;
}

/** GET from Blockscout; on HTTP 403 or 429 retry once on Routescan. Other failures are not retried. */
export async function getWithRoutescanFallback(o: FallbackOptions): Promise<{ provider: Provider; body: unknown }> {
  const now = o.now ?? (() => performance.now());
  const attempt = async (provider: Provider, url: string) => {
    const t0 = now();
    let res;
    try {
      res = await o.fetch(url);
    } catch {
      emit(o.telemetry, provider, t0, "network_error", now);
      throw new ExplorerError("network_error", provider);
    }
    const outcome = outcomeOf(res.status);
    if (outcome !== "ok") {
      emit(o.telemetry, provider, t0, outcome, now);
      return { res, outcome } as const;
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      emit(o.telemetry, provider, t0, "bad_body", now);
      throw new ExplorerError("bad_body", provider);
    }
    emit(o.telemetry, provider, t0, "ok", now);
    return { res, outcome, body } as const;
  };

  const first = await attempt("blockscout", o.blockscoutUrl);
  if (first.outcome === "ok") return { provider: "blockscout", body: first.body };
  if (!shouldFallback(first.res.status)) throw new ExplorerError(first.outcome, "blockscout");
  const second = await attempt("routescan", o.routescanUrl);
  if (second.outcome === "ok") return { provider: "routescan", body: second.body };
  throw new ExplorerError(second.outcome, "routescan");
}

export type CodeKind = "empty" | "delegated-7702" | "contract";

/** Classifies raw eth_getCode output. Only exactly 0xef0100 || 20-byte address counts as delegated. */
export function classifyCode(code: string | null | undefined): CodeKind {
  const c = (code ?? "0x").toLowerCase();
  if (c === "0x" || c === "") return "empty";
  if (c.length === 2 + 46 && c.startsWith("0xef0100")) return "delegated-7702";
  return "contract";
}

/** An EOA has empty code or an EIP-7702 delegation indicator. A delegated EOA must not be treated as a contract. */
export const isEoaCode = (code: string | null | undefined): boolean => classifyCode(code) !== "contract";

export interface EoaCheck {
  kind: CodeKind;
  isEoa: boolean;
  delegate?: string;
}

/** eth_getCode over JSON-RPC with telemetry. The address stays in the request body only, never in events. */
export async function checkEoaViaRpc(o: {
  fetch: FetchLike;
  rpcUrl: string;
  address: string;
  telemetry?: TelemetrySink;
  now?: () => number;
}): Promise<EoaCheck> {
  const now = o.now ?? (() => performance.now());
  const t0 = now();
  let res;
  try {
    res = await o.fetch(o.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [o.address, "latest"] }),
    });
  } catch {
    emit(o.telemetry, "rpc", t0, "network_error", now);
    throw new ExplorerError("network_error", "rpc");
  }
  const outcome = outcomeOf(res.status);
  if (outcome !== "ok") {
    emit(o.telemetry, "rpc", t0, outcome, now);
    throw new ExplorerError(outcome, "rpc");
  }
  let j: any;
  try {
    j = await res.json();
  } catch {
    emit(o.telemetry, "rpc", t0, "bad_body", now);
    throw new ExplorerError("bad_body", "rpc");
  }
  if (typeof j?.result !== "string" || !/^0x[0-9a-fA-F]*$/.test(j.result)) {
    emit(o.telemetry, "rpc", t0, "bad_body", now);
    throw new ExplorerError("bad_body", "rpc");
  }
  emit(o.telemetry, "rpc", t0, "ok", now);
  const kind = classifyCode(j.result);
  return { kind, isEoa: kind !== "contract", ...(kind === "delegated-7702" ? { delegate: "0x" + j.result.slice(8) } : {}) };
}
