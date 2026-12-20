// Event-driven anvil demo (task D-81): newHeads over WebSocket -> stealth announcement match -> sponsored
// EIP-8141 sweep frame submitted in the same head. No polling anywhere: anvil readiness is read from its stdout,
// payer transactions use anvil's unlocked dev accounts on an automining throwaway chain, and the watcher only
// reacts to `eth_subscription` pushes. Nothing leaves 127.0.0.1. Run: `npm run demo:watch8141`.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { encodeAbiParameters, encodeFunctionData, getAddress, parseAbi, toHex, type Address, type Hex } from "viem";
import { ANNOUNCER } from "../src/receive.js";
import { deriveStealthAddress, generateStealthKeys } from "../src/stealth.js";
import { LocalFrameSink, startSweepWatcher, WsRpc, type Accepted, type WatchEvent } from "../src/watch8141.js";

const OUT = new URL("../../contracts/out/", import.meta.url);
export const DEMO_ARTIFACTS = ["ERC5564Announcer.sol/ERC5564Announcer.json", "MockERC20Permit.sol/MockERC20Permit.json"].map((p) => new URL(p, OUT));
const artifact = (u: URL) => {
  const j = JSON.parse(readFileSync(u, "utf8"));
  return { bytecode: j.bytecode.object as Hex, deployed: j.deployedBytecode.object as Hex };
};

const tokenAbi = parseAbi(["function mint(address,uint256)", "function balanceOf(address) view returns (uint256)"]);
const announcerAbi = parseAbi(["function announce(uint256,address,bytes,bytes)"]);

/** Start anvil and resolve when it prints its listening line (no RPC probing loop). */
export function startAnvil(port: number, bin = process.env.ANVIL ?? "anvil"): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ["--hardfork", "prague", "--port", String(port)], { stdio: ["ignore", "pipe", "ignore"] });
    let buf = "";
    const onData = (d: Buffer) => {
      buf += d.toString();
      if (buf.includes("Listening on")) {
        p.stdout!.off("data", onData);
        p.stdout!.resume();
        resolve(p);
      }
    };
    p.stdout!.on("data", onData);
    p.once("error", reject);
    p.once("exit", (code) => reject(new Error(`anvil exited (${code}) before listening`)));
  });
}

export type DemoResult = {
  chainId: bigint;
  events: WatchEvent[];
  accepted: Accepted[];
  stealthAddress: Address;
  receiver: Address;
  sponsor: Address;
  paid: bigint;
  fee: bigint;
  announceBlock: bigint;
  submittedBlock: bigint;
  latencyMs: number;
  watcherMethods: string[];
  anvilOn0x06: string;
};

export async function runWatch8141Demo(port: number): Promise<DemoResult> {
  const anvil = await startAnvil(port);
  const url = `ws://127.0.0.1:${port}`;
  const payerRpc = await WsRpc.connect(url);
  const watcherRpc = await WsRpc.connect(url);
  try {
    const [payer, sponsorEoa, receiverEoa] = (await payerRpc.request<Address[]>("eth_accounts")).map((a) => getAddress(a));
    const chainId = BigInt(await payerRpc.request<Hex>("eth_chainId"));
    // The payer also waits on pushed heads, not on a timer: after each send it re-reads the receipt only when a
    // new head arrives (automine produces one per transaction).
    type Receipt = { status: Hex; contractAddress: Address | null; blockNumber: Hex };
    let headWaiters: (() => void)[] = [];
    const stopPayerHeads = await payerRpc.subscribeNewHeads(() => {
      const w = headWaiters;
      headWaiters = [];
      for (const f of w) f();
    });
    const waitHead = () => new Promise<void>((r) => headWaiters.push(r));
    const send = async (tx: { to?: Address; data: Hex }) => {
      let next = waitHead(); // registered before the read, so no head is missed
      const hash = await payerRpc.request<Hex>("eth_sendTransaction", [{ from: payer, ...tx }]);
      let r: Receipt | null;
      while (!(r = await payerRpc.request<Receipt | null>("eth_getTransactionReceipt", [hash]))) {
        await next;
        next = waitHead();
      }
      if (r.status !== "0x1") throw new Error(`tx ${hash} reverted`);
      return r;
    };

    // Canonical ERC-5564 announcer address with the local copy of its code; a mock fee/sweep token.
    await payerRpc.request("anvil_setCode", [ANNOUNCER, artifact(DEMO_ARTIFACTS[0]!).deployed]);
    const token = getAddress(
      (await send({ data: (artifact(DEMO_ARTIFACTS[1]!).bytecode + encodeAbiParameters([{ type: "string" }, { type: "string" }], ["USD Coin", "USDC"]).slice(2)) as Hex })).contractAddress!,
    );

    const keys = generateStealthKeys();
    const fee = 150_000n;
    const sink = new LocalFrameSink(chainId, { sponsor: sponsorEoa!, feeToken: token, minFee: fee });
    const events: WatchEvent[] = [];
    let announcedAt = 0;
    let submittedAt = 0;
    let resolveSubmitted!: (e: WatchEvent) => void;
    const submitted = new Promise<WatchEvent>((r) => (resolveSubmitted = r));
    const watcher = await startSweepWatcher({
      rpc: watcherRpc,
      keys,
      announcer: ANNOUNCER,
      token,
      receiver: receiverEoa!,
      sponsor: sponsorEoa!,
      fee,
      submit: sink.submit,
      onEvent: (e) => {
        events.push(e);
        if (e.kind === "submitted") {
          submittedAt = performance.now();
          resolveSubmitted(e);
        }
      },
    });

    // Decoy: a payment to someone else's meta-address must not trigger a sweep.
    const other = generateStealthKeys();
    const decoy = deriveStealthAddress(other.metaAddress);
    const announce = (p: ReturnType<typeof deriveStealthAddress>) =>
      send({ to: ANNOUNCER, data: encodeFunctionData({ abi: announcerAbi, functionName: "announce", args: [1n, p.stealthAddress, p.ephemeralPublicKey, toHex(p.viewTag, { size: 1 })] }) });
    await send({ to: token, data: encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [decoy.stealthAddress, 5_000_000n] }) });
    await announce(decoy);

    // The real payment: fund the one-time address, then announce it.
    const pay = deriveStealthAddress(keys.metaAddress);
    const paid = 10_000_000n;
    await send({ to: token, data: encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [pay.stealthAddress, paid] }) });
    announcedAt = performance.now();
    const announceReceipt = await announce(pay);

    const done = (await Promise.race([
      submitted,
      new Promise((_, rej) => setTimeout(() => rej(new Error("no sweep submitted within 10 s")), 10_000).unref()),
    ])) as Extract<WatchEvent, { kind: "submitted" }>;
    await watcher.stop();
    await stopPayerHeads();

    let anvilOn0x06 = "accepted";
    try {
      await payerRpc.request("eth_sendRawTransaction", [sink.accepted[0]!.raw]);
    } catch (e) {
      anvilOn0x06 = `rejected: ${(e as Error).message}`;
    }

    return {
      chainId,
      events,
      accepted: sink.accepted,
      stealthAddress: getAddress(pay.stealthAddress),
      receiver: receiverEoa!,
      sponsor: sponsorEoa!,
      paid,
      fee,
      announceBlock: BigInt(announceReceipt.blockNumber),
      submittedBlock: done.head.number,
      latencyMs: Math.max(0, submittedAt - announcedAt),
      watcherMethods: [...watcherRpc.methods],
      anvilOn0x06,
    };
  } finally {
    payerRpc.close();
    watcherRpc.close();
    anvil.kill();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 8900 + Math.floor(Math.random() * 300));
  const r = await runWatch8141Demo(port);
  const log = console.log;
  log(`chain ${r.chainId} (local anvil, throwaway)`);
  for (const e of r.events) {
    if (e.kind === "head") log(`head ${e.head.number} announcements=${e.announcements}`);
    else if (e.kind === "submitted") log(`  sweep submitted: ${e.stealthAddress} -> receiver ${e.amount}, sponsor fee ${e.fee}, txHash ${e.txHash}`);
    else log(`  ${e.kind}: ${JSON.stringify(e, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  }
  log(`announce block ${r.announceBlock}, sweep submitted on head ${r.submittedBlock}, ${r.latencyMs.toFixed(1)} ms after announce (local, single run)`);
  log(`frames: ${r.accepted[0]!.tx.frames.map((f) => ["DEFAULT", "VERIFY", "SENDER", "PROOF"][f.mode]).join(" | ")}, payer frame ${r.accepted[0]!.payerFrame}`);
  log(`watcher RPC methods: ${[...new Set(r.watcherMethods)].join(", ")}`);
  log(`anvil on the 0x06 raw tx: ${r.anvilOn0x06}`);
}
