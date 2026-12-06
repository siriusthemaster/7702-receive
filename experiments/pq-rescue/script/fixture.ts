// One ERC-8441 scheme 3 payment and the matching ERC-8810 entry values, from a PUBLIC test seed.
// Output: JSON on stdout for the forge test (vm.ffi). Nothing here is a real key: the seed is published.
// Uses erc8441-ts (branch feat/erc8810-backup or main after PR 2) from $ERC8441_TS.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const lib = resolve(process.env.ERC8441_TS ?? 'work/erc8441-ts');
const { generateStealthAddress } = await import(`${lib}/src/sender.ts`);
const { createScanner, sharedSecretOf } = await import(`${lib}/src/scanner.ts`);
const { deriveStealthKey } = await import(`${lib}/src/stealth.ts`);
const { decodeMetaAddress } = await import(`${lib}/src/meta.ts`);
const { deriveBackup, recoveryCommitment, ERC8810_REGISTRY } = await import(`${lib}/src/backup.ts`);
const { keccak_256 } = await import(`${lib}/node_modules/@noble/hashes/sha3.js`);
const { secp256k1 } = await import(`${lib}/node_modules/@noble/curves/secp256k1.js`);

const ALG_SLH = 0x51; // experimental, not assigned under EIP-7932
const SEPOLIA = 11155111n;
const hex = (b: Uint8Array) => '0x' + Buffer.from(b).toString('hex');
const sha = (s: string) => new Uint8Array(createHash('sha256').update(s).digest());
const addr = (pub: Uint8Array) => hex(keccak_256(pub.slice(1)).slice(12));
const cat = (...a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const word = (a: string) => cat(new Uint8Array(12), Buffer.from(a.slice(2), 'hex'));

const seed = sha('eph pq-rescue PUBLIC test seed v0'); // backup seed E (24 words), public on purpose
const rKey = sha('eph pq-rescue PUBLIC test recipient key v0'); // throwaway secp256k1 key of R
const R = addr(secp256k1.getPublicKey(rKey, false));

const backup = deriveBackup(seed, R, { chainId: SEPOLIA, registry: ERC8810_REGISTRY });
const meta = decodeMetaAddress(backup.stealth.metaAddress);

// Sender side, fixed test randomness.
const pay = generateStealthAddress(backup.stealth.metaAddress, {
  ephemeralSecretKey: sha('eph pq-rescue PUBLIC test esk v0'),
  encapsulationRandomness: sha('eph pq-rescue PUBLIC test m v0'),
});

// Recipient side: recompute ss from the announcement and the one-time key.
const scanner = createScanner(backup.stealth.trackingKey, meta.spendingPublicKey);
const ss: Uint8Array = sharedSecretOf(scanner, pay.ephemeralPubKey);
const eKey: Uint8Array = deriveStealthKey(backup.stealth.masterKey, ss);
const E = addr(secp256k1.getPublicKey(eKey, false));
if (E.toLowerCase() !== pay.stealthAddress.toLowerCase()) throw new Error('stealth address mismatch');

// Per-payment blinder and the PQ (SLH-DSA) key seed. Both EXPERIMENTAL derivations.
const blind = keccak_256(cat(new TextEncoder().encode('eph.pqrescue.blind.v0'), ss));
const slhTag = keccak_256(new TextEncoder().encode('PQRecoveryRegistry/slh-dsa-sha2-128s/experimental-v0'));
const slhSeed = keccak_256(cat(slhTag, seed, word(R)));
const pk = execFileSync(process.env.SLH_PY ?? 'python3', ['script/slh.py', 'pk', hex(slhSeed)]).toString().trim();
const commitment = recoveryCommitment(ALG_SLH, Buffer.from(pk.slice(2), 'hex'));

process.stdout.write(JSON.stringify({
  recipient: R,
  stealth: E,
  stealthKey: hex(eKey),
  blind: hex(blind),
  slhSeed: hex(slhSeed),
  slhPk: pk,
  commitment,
  rotationHash: backup.recovery.rotationHash,
  ephemeralPubKey: hex(pay.ephemeralPubKey),
  viewTag: pay.viewTag,
}));
