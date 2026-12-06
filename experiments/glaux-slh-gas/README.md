# glaux SLH-DSA verifier as a dormant backup spend path (gas note)

Date: 2026-12-06. Local only: an anvil fork (read-only state from Sepolia, chain id forced to 31337), no public-network
transactions, no keystores (anvil's public default mnemonic only). Everything here is a measurement prototype, not for funds.

## What was measured

- Verifier: `GlauxSlhVerifier` from glaux v0.1.1 (bernalli/glaux, MIT, unaudited, local test bench per its own docs).
  Built with the glaux settings (solc 0.8.28, legacy pipeline, optimizer 10000, prague). Runtime is 2,058 bytes and its
  keccak matches `codehash.lock` (`0xe12f5699...7039`).
- Algorithm: Pure SLH-DSA-SHA2-128s (FIPS 205), 32 byte public key, 7,856 byte signature, empty context, 32 byte message.
- Prototype delegate: `src/SlhBackupSweep.sol`. An EIP-7702 EOA delegates to it, commits `keccak256(slhPubKey)` once
  (`setReserve`, self-call only), and later anyone can submit `pqSweep(pk, to, sig)` to move the whole ETH balance to
  `to`. The signed message is `keccak256(abi.encode(tag, chainid, account, nonce, to))`, nonce kept in namespaced
  storage. `ecdsaSweep` is the same sweep authorized by the account key, as a baseline.
- Reproduce: `./setup.sh && python3 measure.py` (needs foundry and `pip install slh-dsa`). Raw output: `results.json`
  (fork block 12281747) and `results-run2.json` (second run, new random SLH key).

## Results (gas)

| What | Gas |
| --- | --- |
| `verifyPure` execution, ACVP positive vector `pos/k0/d0/det` | 811,945 |
| `verifyPure` execution, valid signatures over 12 digests (run 1) | 797,210 min, 855,760 median, 870,475 max |
| `verifyPure` execution, same test (run 2) | median 850,945 |
| `verifyPure` as a plain tx, incl. 21,000 and 8,196 byte calldata | about 956,000 to 995,000 |
| `pqSweep` through the 7702 delegate (one tx, 8,068 byte calldata) | 1,016,297 (run 1), 1,006,717 (run 2) |
| `ecdsaSweep` baseline, same delegate | 42,583 |
| One-time setup: self-sponsored type-4 tx with `setReserve` | 56,442 |

Notes on the numbers:

- Execution gas depends on the signed digest (it varies by about 10 percent), and a wrong message costs the same
  order as a right one: there is no early exit.
- Calldata is 8,068 bytes for `pqSweep`. At standard calldata pricing that is 126,736 gas. The EIP-7623 floor for that
  calldata is 337,840, below execution cost, so the standard price is what binds.
- Dormant cost is zero on the classical path: `exit` and the ECDSA flow never read the reserve slot. The only
  standing cost is the one-time commitment write.
- Replaying a used `pqSweep` reverts (nonce).

## What it means for the 7702 receive delegate

1. It fits as a rescue path, not as an everyday path. About 1.0M gas per sweep is roughly 24 times the ECDSA baseline
   of the same prototype.
2. It cannot sit inside the ERC-4337 flow of `StealthSweepAccount`. The glaux post quotes ERC-7562 limits of 500,000
   verification gas and 8,192 bytes for a whole packed user operation. One signature here is already 7,856 bytes and
   one verification is above 500,000 gas. A backup path would be a plain transaction to the delegate, submitted by
   any relayer, which is how `pqSweep` is measured.
3. Compared with the figures in Vitalik's 4 Dec post (leanSPHINCS about 100k to 300k gas, EIP-8288 target under 25k
   and later about 4k), this SLH-DSA verifier is a different, much heavier tool: median execution here is about 2.9x
   the top of that leanSPHINCS range. Its value is a separate hash-only assumption and a verifier that exists today,
   not a cheap one.

## Not solved, on purpose

- Where the commitment comes from for a one-time stealth address (the current `StealthSweepAccount` has no storage and
  is delegated per payment). The commitment has to be bound at delegation time and the SLH-DSA key has to be derived
  and backed up by the recipient. Needs a design before any real use.
- glaux says do not hold real funds, no canonical deployment exists, and it is unaudited. This note does not change that.
- Hardware wallets and key custody for SLH-DSA keys are unverified (also per the glaux post).
- Gas is measured on Prague rules in a fork. No Osaka run.
