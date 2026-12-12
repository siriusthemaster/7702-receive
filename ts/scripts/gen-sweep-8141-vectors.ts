// Generates test/vectors/sweep-sponsor-8141.json: the split sweep sponsor tx (PR 12907 layout) hashed under PR 12882.
import { writeFileSync } from "node:fs";
import type { Address, Hex } from "viem";
import { buildSplitSweepFrames, encodeFrameTx, frameTxHashes } from "../src/frames8141.js";

const base = {
  sender: "0x1111111111111111111111111111111111111111" as Address,
  sponsor: "0x2222222222222222222222222222222222222222" as Address,
  feeToken: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address,
  fee: 200_000n,
  sweepTarget: "0x3333333333333333333333333333333333333333" as Address,
  sweepData: "0xdeadbeef" as Hex,
};
const tx = (proof: Hex) => ({ chainId: 1n, nonce: 7n, sender: base.sender, frames: buildSplitSweepFrames({ ...base, senderSignatureProof: proof }), maxFee: 10n ** 9n, maxPriorityFee: 10n ** 8n });
const p1 = `0x1b${"11".repeat(32)}${"22".repeat(32)}` as Hex;
const p2 = `0x1c${"33".repeat(32)}${"44".repeat(32)}` as Hex;
const out = [p1, p2].map((p, i) => {
  const raw = encodeFrameTx(tx(p));
  return { name: i === 0 ? "split-sweep-sponsor" : "split-sweep-sponsor-other-proof", rawTransaction: raw, ...frameTxHashes(raw) };
});
writeFileSync(new URL("../test/vectors/sweep-sponsor-8141.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
console.log(out.map((o) => `${o.name} txHash ${o.txHash} sigHash ${o.sigHash}`).join("\n"));
