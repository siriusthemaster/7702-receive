import { test } from "node:test";
import assert from "node:assert/strict";
import { recoverTypedDataAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  checkAnnouncement,
  deriveStealthAddress,
  fromPrivateKeys,
  generateStealthKeys,
  parseMeta,
  stealthAddressFrom,
  stealthPrivateKey,
} from "../src/stealth.js";
import { existsSync } from "node:fs";
import { hashTypedData } from "viem";
import { quoteFee, signSweep, sweepDomain, SWEEP_TYPES, type Sweep } from "../src/receive.js";

// Worked example published by ephemeral (never fund these keys).
const W = {
  P_spend: "0x023be430d8668638a68ff14b443d0751feb962baac1ef8b19f7689b98ab7372672",
  P_view: "0x021e1d22fe68906d331fbf56d8d377da2c5ee96af9ff18773cdd62ba0e997282a3",
  P_e: "0x0379cc9a6af9d816bc02cdad69aea1eb9f55b43e5fa0331e86f99c3698442d555d",
  s_h: "0xc17d8e71241c4fefb2a5c06f3080e359ec67ce42f3123736d6381ce5af956076",
  stealth: "0xF236126F35184De906A7Cdeb00432a682F8352F4",
};

test("parseMeta splits and validates", () => {
  const m = parseMeta("st:eth:0x" + W.P_spend.slice(2) + W.P_view.slice(2));
  assert.equal(m.PSpend, W.P_spend);
  assert.equal(m.PView, W.P_view);
  assert.throws(() => parseMeta("0x1234"));
});

test("derive -> check -> private key round trip", () => {
  const k = generateStealthKeys();
  for (let i = 0; i < 5; i++) {
    const p = deriveStealthAddress(k.metaAddress);
    const r = checkAnnouncement(k, { stealthAddress: p.stealthAddress, ephemeralPublicKey: p.ephemeralPublicKey, viewTag: p.viewTag });
    assert.ok(r.match);
    assert.equal(r.sharedHash, p.sharedHash);
    assert.equal(privateKeyToAccount(stealthPrivateKey(k.pSpend, r.sharedHash!)).address, p.stealthAddress);
  }
});

test("other receivers do not match", () => {
  const a = generateStealthKeys();
  const b = generateStealthKeys();
  const p = deriveStealthAddress(a.metaAddress);
  assert.equal(checkAnnouncement(b, { stealthAddress: p.stealthAddress, ephemeralPublicKey: p.ephemeralPublicKey }).match, false);
});

test("worked example: P_spend + s_h*G gives the published stealth address and view tag", () => {
  assert.equal(stealthAddressFrom(W.P_spend as Hex, W.s_h as Hex), W.stealth);
  assert.equal(parseInt(W.s_h.slice(2, 4), 16), 0xc1);
});

const SAMPLE: Sweep = {
  to: "0x000000000000000000000000000000000000dEaD",
  tokens: ["0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "0xdAC17F958D2ee523a2206206994597C13D831ec7"],
  sweepEth: true,
  feeToken: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  fee: 123456n,
  feeRecipient: "0x1111111111111111111111111111111111111111",
  nonce: 3n,
  deadline: 1_900_000_000n,
};

test("signSweep recovers to the stealth address over the shared domain", async () => {
  const key = ("0x" + "ab".repeat(32)) as Hex;
  const item = await signSweep({ stealthKey: key, chainId: 31337, sweep: SAMPLE });
  const rec = await recoverTypedDataAddress({
    domain: sweepDomain(31337, item.stealth),
    types: SWEEP_TYPES,
    primaryType: "Sweep",
    message: SAMPLE,
    signature: item.sig,
  });
  assert.equal(rec, item.stealth);
});

// Cross-check against the SDK 0.3.0 implementation (read only, other worker's repo).
const UPSTREAM = "/workspace/tacit_stealth_spec/sdk/src/sweep.ts";
test("Sweep digest matches @ephmoney/stealth-receive 0.3.0 sweep7702Digest", { skip: !existsSync(UPSTREAM) }, async () => {
  const up = await import(UPSTREAM);
  const stealth = privateKeyToAccount(("0x" + "cd".repeat(32)) as Hex).address;
  for (const chainId of [1, 8453, 31337]) {
    const mine = hashTypedData({ domain: sweepDomain(chainId, stealth), types: SWEEP_TYPES, primaryType: "Sweep", message: SAMPLE });
    const theirs = up.sweep7702Digest(SAMPLE, stealth, chainId);
    assert.equal(mine.toLowerCase(), String(theirs).toLowerCase());
  }
});

test("quoteFee adds margin", () => {
  // 100k gas at 1 gwei = 1e14 wei; at 3000 USDC (6 dp) per ETH -> 0.3 USDC, +20% = 0.36
  assert.equal(quoteFee(100_000n, 1_000_000_000n, 3000n * 10n ** 6n), 360_000n);
});
