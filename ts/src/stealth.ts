// ERC-5564 scheme 1 (secp256k1 + view tags), self-contained.
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { getAddress, type Hex } from "viem";

const G = secp256k1.ProjectivePoint.BASE;
const N = secp256k1.CURVE.n;
const strip = (h: string) => h.replace(/^0x/i, "");
const hx = (b: Uint8Array) => ("0x" + bytesToHex(b)) as Hex;
const big = (b: Uint8Array) => BigInt("0x" + bytesToHex(b));

export type StealthKeys = { pSpend: Hex; pView: Hex; PSpend: Hex; PView: Hex; metaAddress: Hex };
export type Payment = { stealthAddress: Hex; ephemeralPublicKey: Hex; viewTag: number; sharedHash: Hex };

function pointToAddress(p: InstanceType<typeof secp256k1.ProjectivePoint>): Hex {
  const u = p.toRawBytes(false);
  return getAddress(hx(keccak_256(u.slice(1)).slice(12)));
}

export function generateStealthKeys(): StealthKeys {
  const s = secp256k1.utils.randomPrivateKey();
  const v = secp256k1.utils.randomPrivateKey();
  return fromPrivateKeys(hx(s), hx(v));
}

export function fromPrivateKeys(pSpend: Hex, pView: Hex): StealthKeys {
  const PSpend = hx(secp256k1.getPublicKey(hexToBytes(strip(pSpend)), true));
  const PView = hx(secp256k1.getPublicKey(hexToBytes(strip(pView)), true));
  return { pSpend, pView, PSpend, PView, metaAddress: ("0x" + strip(PSpend) + strip(PView)) as Hex };
}

export function parseMeta(meta: string): { PSpend: Hex; PView: Hex } {
  const raw = strip(meta.trim().replace(/^st:eth:/i, "")).toLowerCase();
  if (!/^[0-9a-f]{132}$/.test(raw)) throw new Error("meta-address must be 66 bytes (two compressed keys)");
  const PSpend = ("0x" + raw.slice(0, 66)) as Hex;
  const PView = ("0x" + raw.slice(66)) as Hex;
  secp256k1.ProjectivePoint.fromHex(strip(PSpend));
  secp256k1.ProjectivePoint.fromHex(strip(PView));
  return { PSpend, PView };
}

function shared(priv: Uint8Array, pub: Hex): Uint8Array {
  return keccak_256(secp256k1.getSharedSecret(priv, hexToBytes(strip(pub)), true));
}

/** Sender side: one fresh one-time address for a meta-address. */
export function deriveStealthAddress(meta: string, ephemeralPriv?: Hex): Payment {
  const { PSpend, PView } = parseMeta(meta);
  const e = ephemeralPriv ? hexToBytes(strip(ephemeralPriv)) : secp256k1.utils.randomPrivateKey();
  const sh = shared(e, PView);
  const P = secp256k1.ProjectivePoint.fromHex(strip(PSpend)).add(G.multiply(big(sh)));
  return {
    stealthAddress: pointToAddress(P),
    ephemeralPublicKey: hx(secp256k1.getPublicKey(e, true)),
    viewTag: sh[0]!,
    sharedHash: hx(sh),
  };
}

/** Receiver side: does this announcement belong to us? Uses only the view key plus the public spend key. */
export function checkAnnouncement(
  keys: { pView: Hex; PSpend: Hex },
  ann: { stealthAddress: string; ephemeralPublicKey: Hex; viewTag?: number },
): { match: boolean; sharedHash?: Hex } {
  // Anyone can announce, so the ephemeral key and stealth address come from untrusted logs. A key that is not a valid
  // secp256k1 point (wrong length, bad prefix, off-curve, not hex) or a missing address is a clean miss, never a throw,
  // so one bad announcement cannot stop a scan. The receiver's own keys are parsed outside the try and still throw.
  const PSpend = secp256k1.ProjectivePoint.fromHex(strip(keys.PSpend));
  const pView = hexToBytes(strip(keys.pView));
  let sh: Uint8Array;
  try {
    if (typeof ann.ephemeralPublicKey !== "string" || typeof ann.stealthAddress !== "string") return { match: false };
    sh = shared(pView, ann.ephemeralPublicKey);
  } catch {
    return { match: false };
  }
  if (ann.viewTag !== undefined && sh[0] !== ann.viewTag) return { match: false };
  const P = PSpend.add(G.multiply(big(sh)));
  // P at infinity would need s_h = -p_spend mod n: not reachable for a sender who does not hold p_spend.
  const match = pointToAddress(P).toLowerCase() === ann.stealthAddress.toLowerCase();
  return match ? { match, sharedHash: hx(sh) } : { match: false };
}

/** Receiver side: one-time private key. Needs the spend key. */
export function stealthPrivateKey(pSpend: Hex, sharedHash: Hex): Hex {
  const k = (big(hexToBytes(strip(pSpend))) + big(hexToBytes(strip(sharedHash)))) % N;
  return ("0x" + k.toString(16).padStart(64, "0")) as Hex;
}

/** P_stealth = P_spend + s_h * G, as an address. */
export function stealthAddressFrom(PSpend: Hex, sharedHash: Hex): Hex {
  return pointToAddress(secp256k1.ProjectivePoint.fromHex(strip(PSpend)).add(G.multiply(big(hexToBytes(strip(sharedHash))))));
}
