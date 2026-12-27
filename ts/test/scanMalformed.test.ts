// An ERC-5564 Announcer is permissionless: anyone can emit a log with any ephemeral key. A malformed key must be a
// clean miss for checkAnnouncement and must not stop scan() from finding the receiver's real payments.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex, PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { checkAnnouncement, deriveStealthAddress, generateStealthKeys } from "../src/stealth.js";
import { scan } from "../src/receive.js";

const k = generateStealthKeys();
const good = deriveStealthAddress(k.metaAddress);
const vt = (n: number) => ("0x" + n.toString(16).padStart(2, "0")) as Hex;

// x = 5 is not the x coordinate of any secp256k1 point (5^3 + 7 = 132 is not a square mod p).
const OFF_CURVE = ("0x02" + "0".repeat(63) + "5") as Hex;
const MALFORMED: [string, unknown][] = [
  ["empty", "0x"],
  ["32 bytes", "0x" + "11".repeat(32)],
  ["34 bytes", good.ephemeralPublicKey + "00"],
  ["bad prefix 0x05", "0x05" + good.ephemeralPublicKey.slice(4)],
  ["off curve", OFF_CURVE],
  ["odd-length hex", good.ephemeralPublicKey.slice(0, -1)],
  ["not hex", "0x02" + "zz".repeat(32)],
  ["all zero 33 bytes", "0x" + "00".repeat(33)],
  ["65-byte uncompressed with bad prefix", "0x07" + "11".repeat(64)],
  ["undefined", undefined],
];

for (const [name, epk] of MALFORMED) {
  test(`checkAnnouncement: malformed ephemeral key (${name}) is a miss, not a throw`, () => {
    for (const viewTag of [undefined, good.viewTag]) {
      const r = checkAnnouncement(k, { stealthAddress: good.stealthAddress, ephemeralPublicKey: epk as Hex, viewTag });
      assert.deepEqual(r, { match: false });
    }
  });
}

test("checkAnnouncement: missing stealth address is a miss, not a throw", () => {
  const r = checkAnnouncement(k, { stealthAddress: undefined as unknown as string, ephemeralPublicKey: good.ephemeralPublicKey });
  assert.deepEqual(r, { match: false });
});

test("checkAnnouncement: a malformed receiver key still throws (caller bug, not untrusted input)", () => {
  assert.throws(() =>
    checkAnnouncement({ pView: k.pView, PSpend: "0x1234" }, { stealthAddress: good.stealthAddress, ephemeralPublicKey: good.ephemeralPublicKey }),
  );
});

test("scan: malformed announcements around a real payment are skipped and the payment is found", async () => {
  let block = 0n;
  const log = (stealthAddress: Hex, ephemeralPubKey: unknown, metadata: unknown) => ({
    args: { schemeId: 1n, stealthAddress, caller: "0x0000000000000000000000000000000000000001", ephemeralPubKey, metadata },
    blockNumber: ++block,
  });
  const logs = [
    ...MALFORMED.map(([, epk]) => log(good.stealthAddress, epk, vt(good.viewTag))),
    log(good.stealthAddress, good.ephemeralPublicKey, vt(good.viewTag) + "deadbeef"),
    log(good.stealthAddress, OFF_CURVE, undefined),
  ];
  const client = { getLogs: async () => logs } as unknown as PublicClient;
  const found = await scan(client, k);
  assert.equal(found.length, 1);
  assert.equal(found[0]!.stealthAddress, good.stealthAddress);
  assert.equal(found[0]!.blockNumber, BigInt(MALFORMED.length + 1));
  assert.equal(privateKeyToAccount(found[0]!.stealthKey).address, good.stealthAddress);
});
