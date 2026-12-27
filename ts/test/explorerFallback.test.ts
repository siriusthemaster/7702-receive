// Author: Sirius (@siriusthemaster)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  getWithRoutescanFallback, checkEoaViaRpc, classifyCode, isEoaCode, ExplorerError,
  type FetchLike, type TelemetryEvent,
} from "../src/explorerFallback.ts";

const fx = (n: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/explorer/${n}.json`, import.meta.url)), "utf8"));
const respond = (f: { status?: number; body?: unknown } & Record<string, unknown>) => {
  const status = f.status ?? 200;
  const body = f.body ?? f;
  return { status, json: async () => body };
};
const BS = "https://blockscout.example/api/v2/addresses/0xSECRETADDR?apikey=SECRETKEY";
const RS = "https://routescan.example/api/v2/addresses/0xSECRETADDR?apikey=SECRETKEY";
const clock = () => { let t = 0; return () => (t += 7); };

for (const name of ["blockscout-403", "blockscout-429"]) {
  test(`falls back to Routescan on ${name}`, async () => {
    const calls: string[] = [];
    const f: FetchLike = async (u) => { calls.push(u); return u === BS ? respond(fx(name)) : respond(fx("routescan-ok")); };
    const r = await getWithRoutescanFallback({ fetch: f, blockscoutUrl: BS, routescanUrl: RS, now: clock() });
    assert.equal(r.provider, "routescan");
    assert.deepEqual(calls, [BS, RS]);
  });
}

test("no fallback on 500 or network error", async () => {
  let n = 0;
  await assert.rejects(getWithRoutescanFallback({ fetch: async () => { n++; return respond({ status: 500, body: {} }); }, blockscoutUrl: BS, routescanUrl: RS }),
    (e: any) => e instanceof ExplorerError && e.outcome === "http_other");
  await assert.rejects(getWithRoutescanFallback({ fetch: async () => { n++; throw new Error("boom " + BS); }, blockscoutUrl: BS, routescanUrl: RS }),
    (e: any) => e.outcome === "network_error" && !e.message.includes("SECRET"));
  assert.equal(n, 2);
});

test("Blockscout success does not touch Routescan; both failing reports routescan outcome", async () => {
  let n = 0;
  const ok = await getWithRoutescanFallback({ fetch: async () => { n++; return respond(fx("routescan-ok")); }, blockscoutUrl: BS, routescanUrl: RS });
  assert.equal(ok.provider, "blockscout");
  assert.equal(n, 1);
  await assert.rejects(getWithRoutescanFallback({ fetch: async () => respond(fx("blockscout-429")), blockscoutUrl: BS, routescanUrl: RS }),
    (e: any) => e.provider === "routescan" && e.outcome === "http_429");
});

test("0xef0100 delegated EOA is preserved as an EOA", async () => {
  const code = fx("rpc-code-delegated").result as string;
  assert.equal(classifyCode(code), "delegated-7702");
  assert.equal(classifyCode(code.toUpperCase().replace("0X", "0x")), "delegated-7702");
  assert.ok(isEoaCode(code));
  assert.ok(isEoaCode("0x") && isEoaCode(null) && isEoaCode(undefined));
  assert.ok(!isEoaCode(fx("rpc-code-contract").result));
  assert.ok(!isEoaCode("0xef0100" + "00".repeat(21))); // wrong length is not a designator
  const r = await checkEoaViaRpc({ fetch: async () => respond(fx("rpc-code-delegated")), rpcUrl: "https://rpc.example", address: "0xabc" });
  assert.deepEqual(r, { kind: "delegated-7702", isEoa: true, delegate: "0x" + "00".repeat(19) + "0a" });
  assert.equal((await checkEoaViaRpc({ fetch: async () => respond(fx("rpc-code-empty")), rpcUrl: "x", address: "0xabc" })).isEoa, true);
  assert.equal((await checkEoaViaRpc({ fetch: async () => respond(fx("rpc-code-contract")), rpcUrl: "x", address: "0xabc" })).isEoa, false);
});

test("telemetry separates latency from outcome and leaks nothing", async () => {
  const ev: TelemetryEvent[] = [];
  const f: FetchLike = async (u) => (u === BS ? respond(fx("blockscout-429")) : respond(fx("routescan-ok")));
  await getWithRoutescanFallback({ fetch: f, blockscoutUrl: BS, routescanUrl: RS, telemetry: (e) => ev.push(e), now: clock() });
  await checkEoaViaRpc({ fetch: async () => respond(fx("rpc-code-delegated")), rpcUrl: "https://rpc.example/KEY", address: "0xSECRETADDR", telemetry: (e) => ev.push(e), now: clock() });
  assert.deepEqual(ev.map((e) => [e.provider, e.outcome]), [["blockscout", "http_429"], ["routescan", "ok"], ["rpc", "ok"]]);
  for (const e of ev) {
    assert.deepEqual(Object.keys(e).sort(), ["latencyMs", "outcome", "provider"]);
    assert.equal(typeof e.latencyMs, "number");
    assert.ok(Number.isInteger(e.latencyMs) && e.latencyMs >= 0);
    assert.ok(!/^\d+$/.test(e.outcome)); // outcome is a code, never the latency
  }
  const s = JSON.stringify(ev);
  for (const bad of ["SECRET", "0x", "apikey", "https", "KEY"]) assert.ok(!s.includes(bad), bad);
});
