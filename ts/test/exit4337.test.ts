import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, keccak256, toEventSelector, toHex, pad, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { generateStealthKeys } from "../src/stealth.js";
import { announcementEvent } from "../src/receive.js";
import { INITCODE_7702, maxCost, DEFAULT_GAS, oneTimeKeys, paymasterAndData, payTo, scheme3Keys, userOpHash08, exitCallData } from "../src/exit4337.js";

const caller = "0x000000000000000000000000000000000000c0de" as Address;
function annLog(schemeId: bigint, stealth: Address, eph: Hex, metadata: Hex) {
  return {
    topics: [toEventSelector(announcementEvent), pad(toHex(schemeId), { size: 32 }), pad(stealth, { size: 32 }), pad(caller, { size: 32 })] as Hex[],
    data: encodeAbiParameters([{ type: "bytes" }, { type: "bytes" }], [eph, metadata]),
  };
}

test("scheme 3 (ML-KEM-768 + secp256k1): pay, scan, spend key controls the one-time address", () => {
  const me = scheme3Keys(new Uint8Array(32).fill(7));
  assert.equal(me.metaAddress.length, 1250);
  const p = payTo({ schemeId: 3, metaAddress: me.metaAddress });
  assert.equal((p.ephemeralPubKey.length - 2) / 2, 1121);
  const other = payTo({ schemeId: 3, metaAddress: scheme3Keys(new Uint8Array(32).fill(9)).metaAddress });
  const logs = [annLog(3n, p.stealthAddress, p.ephemeralPubKey, toHex(Uint8Array.of(p.viewTag))), annLog(3n, other.stealthAddress, other.ephemeralPubKey, toHex(Uint8Array.of(other.viewTag)))];
  const f = oneTimeKeys(logs, { scheme3: me });
  assert.equal(f.length, 1);
  assert.equal(f[0]!.schemeId, 3);
  assert.equal(privateKeyToAccount(f[0]!.oneTimeKey).address, p.stealthAddress);
});

test("scheme 1 (ERC-5564 secp256k1) through the same scanner", () => {
  const k = generateStealthKeys();
  const p = payTo({ schemeId: 1, metaAddress: k.metaAddress });
  const f = oneTimeKeys([annLog(1n, p.stealthAddress, p.ephemeralPubKey as Hex, toHex(Uint8Array.of(p.viewTag)))], { scheme1: k });
  assert.equal(f.length, 1);
  assert.equal(privateKeyToAccount(f[0]!.oneTimeKey).address, p.stealthAddress);
  // a scheme 3 wallet does not see scheme 1 payments and vice versa
  assert.equal(oneTimeKeys([annLog(1n, p.stealthAddress, p.ephemeralPubKey as Hex, "0x00")], { scheme3: scheme3Keys(new Uint8Array(32).fill(1)) }).length, 0);
});

test("paymasterAndData layout matches SweepPaymaster (52 + 64 [+ 65])", () => {
  const pm = "0x00000000000000000000000000000000000000aa" as Address;
  const t = "0x00000000000000000000000000000000000000bb" as Address;
  const d = paymasterAndData({ paymaster: pm, gas: DEFAULT_GAS, feeToken: t, fee: 123n, validUntil: 5, validAfter: 1 });
  assert.equal((d.length - 2) / 2, 116);
  assert.equal(("0x" + d.slice(2 + 104, 2 + 144)) as Hex, t);
  assert.equal(BigInt("0x" + d.slice(2 + 144, 2 + 208)), 123n);
  assert.equal(BigInt("0x" + d.slice(2 + 208, 2 + 220)), 5n);
  assert.equal(BigInt("0x" + d.slice(2 + 220, 2 + 232)), 1n);
  const s = paymasterAndData({ paymaster: pm, gas: DEFAULT_GAS, feeToken: t, fee: 1n, signature: ("0x" + "11".repeat(65)) as Hex });
  assert.equal((s.length - 2) / 2, 181);
});

test("v0.8 userOpHash: 7702 senders hash keccak(delegate) instead of the initCode", () => {
  const op = {
    sender: "0x0000000000000000000000000000000000000001" as Address, nonce: 0n, initCode: INITCODE_7702,
    callData: exitCallData({ to: caller, tokens: [], sweepEth: true, sink: caller, sinkParams: "0x", reserveToken: caller, reserveFor: caller, reserveAmount: 0n }),
    accountGasLimits: pad("0x01", { size: 32 }), preVerificationGas: 1n, gasFees: pad("0x02", { size: 32 }), paymasterAndData: "0x" as Hex, signature: "0x" as Hex,
  };
  const ep = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108" as Address;
  const a = userOpHash08(op, { entryPoint: ep, chainId: 1, delegate: "0x00000000000000000000000000000000000000d1" });
  const b = userOpHash08(op, { entryPoint: ep, chainId: 1, delegate: "0x00000000000000000000000000000000000000d2" });
  const c = userOpHash08(op, { entryPoint: ep, chainId: 11155111, delegate: "0x00000000000000000000000000000000000000d1" });
  assert.notEqual(a, b, "delegate is bound");
  assert.notEqual(a, c, "chainId is bound");
  assert.throws(() => userOpHash08(op, { entryPoint: ep, chainId: 1 }));
  assert.equal(maxCost(DEFAULT_GAS, 10n, true), (120_000n + 250_000n + 60_000n + 60_000n + 80_000n) * 10n);
  void keccak256;
});
