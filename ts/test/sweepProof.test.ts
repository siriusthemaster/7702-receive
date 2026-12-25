// D-107: mainnet sweep proof harness (src/sweepProof.ts, scripts/mainnet-sweep-proof.ts). Author: Sirius (@siriusthemaster).
// Offline tests always run. The anvil mainnet-fork dry run needs a mainnet RPC to fork from (read only) and the forge
// build in contracts/out, so it runs only when FORK_URL is set and SKIP_LIVE is not.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import type { EIP1193RequestFn, Hex } from "viem";
import {
  MAINNET_USDC,
  PINNED_DELEGATE_CODEHASH,
  READ_ONLY_METHODS,
  ReadOnlyViolation,
  canonicalJson,
  designatorTarget,
  mainnetPreflight,
  proofDigest,
  readOnlyRequest,
  withDigest,
} from "../src/sweepProof.js";
import { DRYRUN_ARTIFACTS, runDryRun, statusLine } from "../scripts/mainnet-sweep-proof.js";

test("read-only guard refuses every write or sign method and passes reads", async () => {
  const seen: string[] = [];
  const inner = (async (a: { method: string }) => {
    seen.push(a.method);
    return "0x1";
  }) as unknown as EIP1193RequestFn;
  const req = readOnlyRequest(inner);
  for (const m of ["eth_sendRawTransaction", "eth_sendTransaction", "eth_sign", "eth_signTypedData_v4", "personal_sign", "anvil_setBalance", "evm_mine", "hardhat_setCode", "debug_traceCall"]) {
    await assert.rejects(req({ method: m, params: [] } as never), (e: unknown) => e instanceof ReadOnlyViolation && (e as ReadOnlyViolation).method === m);
  }
  assert.deepEqual(seen, []);
  assert.equal(await req({ method: "eth_chainId" } as never), "0x1");
  assert.deepEqual(seen, ["eth_chainId"]);
  for (const m of READ_ONLY_METHODS) assert.ok(!/send|sign|anvil|evm_|hardhat/.test(m), m);
});

test("canonical JSON is key-order independent and the digest skips the digest field", () => {
  const a = { b: 2n, a: { y: [1n, "x"], x: undefined, z: true } };
  const b = { a: { z: true, y: [1n, "x"] }, b: 2n };
  assert.equal(canonicalJson(a), canonicalJson(b));
  assert.equal(canonicalJson(a), '{\n  "a": {\n    "y": [\n      "1",\n      "x"\n    ],\n    "z": true\n  },\n  "b": "2"\n}\n');
  const d = withDigest({ k: 1n });
  assert.equal(d.digest, proofDigest({ k: 1n }));
  assert.equal(proofDigest(d), d.digest);
  assert.notEqual(proofDigest({ k: 2n }), d.digest);
});

test("designatorTarget reads only an exact 0xef0100 || address", () => {
  const a = "0x128B7436Fb368C434F6f0E47FC4D4e0E462dFA03";
  assert.equal(designatorTarget(`0xef0100${a.slice(2).toLowerCase()}`), a);
  assert.equal(designatorTarget(`0xef0101${a.slice(2)}`), null);
  assert.equal(designatorTarget(`0xef0100${a.slice(2)}00`), null);
  assert.equal(designatorTarget(undefined), null);
  assert.equal(designatorTarget("0x"), null);
});

// Minimal fake chain for preflight: per-address code and balances.
function fakeReader(o: { chainId?: number; code?: Record<string, Hex>; eth?: Record<string, bigint>; token?: Record<string, bigint>; entryPin?: Hex }) {
  const lc = (a: string) => a.toLowerCase();
  const code = Object.fromEntries(Object.entries(o.code ?? {}).map(([k, v]) => [lc(k), v]));
  return {
    getChainId: async () => o.chainId ?? 1,
    getBlock: async () => ({ number: 100n, hash: "0xaa" as Hex, timestamp: 1n, baseFeePerGas: 1n }),
    estimateFeesPerGas: async () => ({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n }),
    getCode: async ({ address }: { address: string }) => code[lc(address)],
    getBalance: async ({ address }: { address: string }) => o.eth?.[lc(address)] ?? 0n,
    getTransactionCount: async () => 0,
    readContract: async ({ functionName, args }: { functionName: string; args?: string[] }) => (functionName === "DELEGATE_CODEHASH" ? o.entryPin : o.token?.[lc(args![0]!)] ?? 0n),
  } as never;
}

test("preflight: missing inputs are pending, not failures; wrong chain and wrong code hash fail", async () => {
  const usdc = { [MAINNET_USDC]: "0x6080" as Hex };
  const p0 = await mainnetPreflight(fakeReader({ code: usdc }), { chainId: 1, token: MAINNET_USDC }, "t");
  assert.equal(p0.ready, false);
  assert.equal(p0.pending.length, 4);
  assert.ok(p0.checks.every((c) => c.ok));

  const p1 = await mainnetPreflight(fakeReader({ chainId: 31337, code: usdc }), { chainId: 1, token: MAINNET_USDC }, "t");
  assert.equal(p1.checks.find((c) => c.name === "chain_id")!.ok, false);

  const delegate = "0x1111111111111111111111111111111111111111";
  const entry = "0x2222222222222222222222222222222222222222";
  const stealth = "0x3333333333333333333333333333333333333333";
  const sponsor = "0x4444444444444444444444444444444444444444";
  const bad = await mainnetPreflight(
    fakeReader({ code: { ...usdc, [delegate]: "0x00", [entry]: "0x60" }, entryPin: PINNED_DELEGATE_CODEHASH, token: { [stealth.toLowerCase()]: 5n }, eth: { [sponsor]: 10n ** 18n } }),
    { chainId: 1, token: MAINNET_USDC, delegate, entry, stealth, sponsor },
    "t",
  );
  assert.equal(bad.ready, false);
  assert.deepEqual(bad.checks.filter((c) => !c.ok).map((c) => c.name), ["delegate_extcodehash_pinned"]);

  // a stealth address that already holds ETH or is delegated elsewhere is not a clean gasless claim
  const other = `0xef0100${"5".repeat(40)}` as Hex;
  const dirty = await mainnetPreflight(
    fakeReader({ code: { ...usdc, [stealth]: other }, eth: { [stealth.toLowerCase()]: 1n }, token: { [stealth.toLowerCase()]: 5n } }),
    { chainId: 1, token: MAINNET_USDC, delegate, stealth },
    "t",
  );
  const failed = dirty.checks.filter((c) => !c.ok).map((c) => c.name);
  assert.ok(failed.includes("stealth_code_clean") && failed.includes("stealth_holds_no_eth"), failed.join());
});

test("status line only moves forward", () => {
  const out: string[] = [];
  const st = statusLine("0xabc", (s) => out.push(s));
  st.step("seen", 1, "a");
  st.step("submitted", 2, "b");
  st.step("requested", 3, "late");
  st.step("submitted", 3, "dup");
  st.step("included", 4, "c");
  st.step("done", 4, "d");
  st.step("failed", 5, "after terminal");
  assert.equal(out.length, 4);
  assert.deepEqual(st.lines.map((l) => l.split(": ")[1]!.split(" ")[0]), ["seen", "submitted", "included", "done"]);
});

const forkUrl = process.env.FORK_URL;
const built = DRYRUN_ARTIFACTS.every((p) => existsSync(new URL(`../../contracts/out/${p}`, import.meta.url)));
const skip = !forkUrl ? "FORK_URL not set" : process.env.SKIP_LIVE ? "SKIP_LIVE set" : !built ? "run forge build in contracts/ first" : false;

test("D-107 dry run on an anvil mainnet fork: proof passes, negatives rejected, artifact deterministic", { skip, timeout: 240_000 }, async () => {
  const forkBlock = process.env.FORK_BLOCK;
  const run = () => runDryRun({ port: 9700 + Math.floor(Math.random() * 250), forkUrl: forkUrl!, forkBlock, log: () => {} });
  const d = (await run()) as Record<string, any>;
  assert.equal(d.ok, true);
  assert.equal(d.author, "Sirius (@siriusthemaster)");
  assert.equal(d.safety.readOnlyGuardRefusedSend, true);
  assert.equal(d.preflight.ready, true);
  assert.equal(d.proof.ok, true);
  assert.equal(d.proof.tx.type, "eip7702");
  assert.equal(d.proof.pinned.delegateCodehashAtBlock, PINNED_DELEGATE_CODEHASH);
  assert.equal(d.proof.stealthState.ethAfter, 0n);
  assert.equal(d.amounts.receiverUsdc, 99_000_000n);
  assert.equal(d.negatives.wrongPin.rejected, true);
  assert.equal(d.negatives.wrongExpectedChainId.rejected, true);
  assert.deepEqual(d.statusLine.map((l: string) => l.split(": ")[1]!.split(" ")[0]), ["seen", "requested", "submitted", "included", "done"]);
  assert.equal(proofDigest(d), d.digest);
  if (forkBlock) {
    const d2 = await run();
    assert.equal(canonicalJson(d2), canonicalJson(d), "same fork block must give a byte-identical artifact");
  }
});
