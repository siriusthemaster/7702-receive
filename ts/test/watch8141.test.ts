import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, getAddress, parseAbi, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { announcementEvent } from "../src/receive.js";
import { deriveStealthAddress, generateStealthKeys, stealthPrivateKey } from "../src/stealth.js";
import { encodeFrameTx, FrameTxInvalid, MODE, runApprovals, type SponsorPolicy } from "../src/frames8141.js";
import { decodeFrameTx, LocalFrameSink, planSponsoredSweep, startSweepWatcher, SweepSkipped, type Head, type WatchEvent } from "../src/watch8141.js";
import { DEMO_ARTIFACTS, runWatch8141Demo } from "../e2e/watch8141-demo.js";

const TOKEN = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const SPONSOR = "0x2222222222222222222222222222222222222222" as Address;
const RECEIVER = "0x4444444444444444444444444444444444444444" as Address;
const ANN = "0x55649E01B5Df198D18D95b5cc5051630cfD45564" as Address;
const policy: SponsorPolicy = { sponsor: SPONSOR, feeToken: TOKEN, minFee: 150_000n };
const transferAbi = parseAbi(["function transfer(address,uint256) returns (bool)"]);
const POLLING = ["eth_blockNumber", "eth_newFilter", "eth_newBlockFilter", "eth_getFilterChanges", "eth_getFilterLogs"];

const rule = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof FrameTxInvalid) return e.rule;
    throw e;
  }
  return "ok";
};

async function onePlan(over: Partial<Parameters<typeof planSponsoredSweep>[0]> = {}) {
  const keys = generateStealthKeys();
  const pay = deriveStealthAddress(keys.metaAddress);
  const stealthKey = stealthPrivateKey(keys.pSpend, pay.sharedHash);
  return planSponsoredSweep({
    chainId: 31337n,
    nonce: 0n,
    stealthAddress: getAddress(pay.stealthAddress),
    stealthKey,
    token: TOKEN,
    balance: 10_000_000n,
    receiver: RECEIVER,
    sponsor: SPONSOR,
    fee: 150_000n,
    ...over,
  });
}

test("planSponsoredSweep: split frames pass PR 12907 and master, fee then sweep of balance - fee, raw round-trips", async () => {
  const p = await onePlan();
  for (const rules of ["master", "pr12907"] as const) assert.equal(runApprovals(p.tx.sender, p.tx.frames, rules, policy).payerFrame, 2);
  assert.deepEqual(p.tx.frames.map((f) => f.mode), [MODE.PROOF, MODE.VERIFY, MODE.VERIFY, MODE.SENDER, MODE.SENDER]);
  const fee = decodeFunctionData({ abi: transferAbi, data: p.tx.frames[3]!.data }).args;
  const sweep = decodeFunctionData({ abi: transferAbi, data: p.tx.frames[4]!.data }).args;
  assert.deepEqual(fee, [SPONSOR, 150_000n]);
  assert.deepEqual(sweep, [RECEIVER, 9_850_000n]);
  assert.equal(p.amount, 9_850_000n);
  assert.equal(encodeFrameTx(decodeFrameTx(p.raw)), p.raw);
  const sink = new LocalFrameSink(31337n, policy);
  assert.equal((await sink.submit(p.raw)).txHash, p.hashes.txHash);
});

test("planSponsoredSweep skips a one-time address whose balance does not cover the fee", async () => {
  await assert.rejects(onePlan({ balance: 150_000n }), SweepSkipped);
  await assert.rejects(onePlan({ balance: 0n }), SweepSkipped);
});

test("LocalFrameSink refuses: proof by another key, wrong chain, duplicate, fee below the sponsor quote", async () => {
  const p = await onePlan();
  // re-sign with an unrelated key but keep tx.sender: the proof no longer recovers to the sender
  const forged = await planSponsoredSweep({ ...decodeArgs(p), stealthKey: generatePrivateKey() });
  assert.equal(await rule(new LocalFrameSink(31337n, policy).submit(forged.raw)), "proof");
  assert.equal(await rule(new LocalFrameSink(1n, policy).submit(p.raw)), "chain");
  const sink = new LocalFrameSink(31337n, policy);
  await sink.submit(p.raw);
  assert.equal(await rule(sink.submit(p.raw)), "duplicate");
  const cheap = await onePlan({ fee: 1n });
  assert.equal(await rule(new LocalFrameSink(31337n, policy).submit(cheap.raw)), "sponsor-refused");
});

function decodeArgs(p: Awaited<ReturnType<typeof onePlan>>) {
  return {
    chainId: p.tx.chainId,
    nonce: p.tx.nonce,
    stealthAddress: p.tx.sender,
    stealthKey: "0x" as Hex,
    token: TOKEN,
    balance: p.amount + 150_000n,
    receiver: RECEIVER,
    sponsor: SPONSOR,
    fee: 150_000n,
  };
}

function annLog(p: ReturnType<typeof deriveStealthAddress>, caller: Address) {
  const topics = encodeEventTopics({ abi: [announcementEvent], eventName: "Announcement", args: { schemeId: 1n, stealthAddress: p.stealthAddress as Address, caller } });
  const data = encodeAbiParameters([{ type: "bytes" }, { type: "bytes" }], [p.ephemeralPublicKey, toHex(p.viewTag, { size: 1 })]);
  return { topics: topics as Hex[], data };
}

test("watcher (in-memory RPC): sweeps a matching announcement on its own head, ignores decoys, sweeps once, never polls", async () => {
  const keys = generateStealthKeys();
  const mine = deriveStealthAddress(keys.metaAddress);
  const decoy = deriveStealthAddress(generateStealthKeys().metaAddress);
  const logsByHead = new Map<Hex, ReturnType<typeof annLog>[]>();
  const methods: string[] = [];
  let push!: (h: Head) => void;
  const rpc = {
    async request<T>(method: string, params: unknown[] = []): Promise<T> {
      methods.push(method);
      if (method === "eth_chainId") return "0x7a69" as T;
      if (method === "eth_getLogs") return (logsByHead.get((params[0] as { blockHash: Hex }).blockHash) ?? []) as T;
      if (method === "eth_call") return toHex(10_000_000n, { size: 32 }) as T;
      if (method === "eth_getTransactionCount") return "0x0" as T;
      throw new Error(`unexpected ${method}`);
    },
    async subscribeNewHeads(cb: (h: Head) => void) {
      methods.push("eth_subscribe");
      push = cb;
      return async () => undefined;
    },
  };
  const sink = new LocalFrameSink(31337n, policy);
  const events: WatchEvent[] = [];
  const submitted: WatchEvent[] = [];
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  const w = await startSweepWatcher({ rpc, keys, announcer: ANN, token: TOKEN, receiver: RECEIVER, sponsor: SPONSOR, fee: 150_000n, submit: sink.submit, onEvent: (e) => {
    events.push(e);
    if (e.kind === "submitted") submitted.push(e);
    if (e.kind === "head" && e.head.number === 3n) resolveDone();
  } });
  const h = (n: number) => ({ number: BigInt(n), hash: toHex(n, { size: 32 }) });
  logsByHead.set(h(1).hash, [annLog(decoy, RECEIVER)]);
  logsByHead.set(h(2).hash, [annLog(mine, RECEIVER)]);
  logsByHead.set(h(3).hash, [annLog(mine, RECEIVER)]); // re-announcement of the same address
  push(h(1));
  push(h(2));
  push(h(3));
  await done;
  await w.stop();
  assert.equal(submitted.length, 1);
  assert.equal((submitted[0] as Extract<WatchEvent, { kind: "submitted" }>).head.number, 2n);
  assert.equal(sink.accepted.length, 1);
  assert.equal(sink.accepted[0]!.tx.sender, getAddress(mine.stealthAddress));
  assert.ok(!events.some((e) => e.kind === "error"), JSON.stringify(events.filter((e) => e.kind === "error")));
  assert.equal(methods.filter((m) => m === "eth_subscribe").length, 1);
  assert.ok(!methods.some((m) => POLLING.includes(m)), methods.join(","));
});

const artifactsMissing = !DEMO_ARTIFACTS.every((u) => existsSync(u));

test("anvil demo: WebSocket newHeads -> announcement -> sponsored EIP-8141 sweep submitted on the same head", { skip: artifactsMissing && "forge build artifacts missing" }, async (t) => {
  let r;
  try {
    r = await runWatch8141Demo(9200 + Math.floor(Math.random() * 300));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return t.skip("anvil not installed");
    throw e;
  }
  assert.equal(r.submittedBlock, r.announceBlock);
  assert.equal(r.accepted.length, 1);
  const a = r.accepted[0]!;
  assert.equal(a.tx.sender, r.stealthAddress);
  assert.equal(a.tx.chainId, r.chainId);
  assert.equal(a.payerFrame, 2);
  assert.deepEqual(decodeFunctionData({ abi: transferAbi, data: a.tx.frames[4]!.data }).args, [r.receiver, r.paid - r.fee]);
  assert.deepEqual(decodeFunctionData({ abi: transferAbi, data: a.tx.frames[3]!.data }).args, [r.sponsor, r.fee]);
  assert.equal(r.events.filter((e) => e.kind === "submitted").length, 1);
  assert.ok(!r.events.some((e) => e.kind === "error" || e.kind === "skipped"));
  assert.equal(r.watcherMethods.filter((m) => m === "eth_subscribe").length, 1);
  assert.ok(!r.watcherMethods.some((m) => POLLING.includes(m)), r.watcherMethods.join(","));
  assert.match(r.anvilOn0x06, /^rejected/); // anvil has no EIP-8141: the frame tx is checked by the local model only
});
