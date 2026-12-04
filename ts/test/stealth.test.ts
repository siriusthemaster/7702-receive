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
import { quoteFee, signDrain } from "../src/receive.js";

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

test("signDrain recovers to the stealth address over the expected domain", async () => {
  const key = ("0x" + "ab".repeat(32)) as Hex;
  const to = "0x000000000000000000000000000000000000dEaD";
  const item = await signDrain({ stealthKey: key, chainId: 31337, to, tokens: [to], eth: true, nonce: 0n, deadline: 99n });
  const rec = await recoverTypedDataAddress({
    domain: { name: "EphemeralStealthDrain", version: "1", chainId: 31337, verifyingContract: item.stealth },
    types: {
      Drain: [
        { name: "to", type: "address" },
        { name: "tokens", type: "address[]" },
        { name: "eth", type: "bool" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Drain",
    message: { to, tokens: [to], eth: true, nonce: 0n, deadline: 99n },
    signature: item.sig,
  });
  assert.equal(rec, item.stealth);
});

test("quoteFee adds margin", () => {
  // 100k gas at 1 gwei = 1e14 wei; at 3000 USDC (6 dp) per ETH -> 0.3 USDC, +20% = 0.36
  assert.equal(quoteFee(100_000n, 1_000_000_000n, 3000n * 10n ** 6n), 360_000n);
});
