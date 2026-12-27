# Deployments and source verification

Author: Sirius (@siriusthemaster)

Scope: every deployed contract that this repo's docs name. The test deployments are on Ethereum Sepolia (chain id 11155111), test ETH only, addresses in `ts/e2e/SEPOLIA.md`. One live Ethereum mainnet StealthSweep7702 is pinned below. This repo did not deploy it in these runs and sent no mainnet transaction.

## Mainnet StealthSweep7702 pin (read only, 27 Dec 2026)

| Field | Value |
| --- | --- |
| Chain | Ethereum mainnet (1) |
| Address | `0x006419CD2b8FD041eC5C0B77206bE43437b9E433` |
| Deploy tx | `0x5b3564e1467389590c1932a4ebbfd8cd3c4a7293c2128db3477f88c3a0b3e095` (status 1, block 26722523) |
| Observed runtime codehash (on-chain, measured) | `0xbb67a3ebd3c17272e0a7a07a7edb19beac79032cfa114e0037137a51d7d95fad` |
| Fresh local build codehash (default profile, measured) | `0xc25037f20c21e3972e02b7c55b429ce536dc9224390f1efd0ed393246ccffa31` |
| Match | No |
| Hash without the last 53 metadata bytes, live and local | `0x700b143b9717542549a22818086c4f516b109493bbb6e1ec066abc424c3dd463` (equal) |

Links for the same address on the same chain (both currently show the contract as unverified, see below): [Etherscan](https://etherscan.io/address/0x006419CD2b8FD041eC5C0B77206bE43437b9E433#code) and [Sourcify](https://repo.sourcify.dev/contracts/full_match/1/0x006419CD2b8FD041eC5C0B77206bE43437b9E433/).

Why the hashes differ. Both runtimes are 5691 bytes, built by solc 0.8.28 (the metadata tail names `0.8.28` in both). 5638 of those bytes, everything before the CBOR metadata, are identical. The only difference is the 32 byte IPFS hash inside the CBOR tail (live `0x227ff9946311a2f3e789c412e3c1eb9d19f30354f45ac1e10f7e6a8a87b35c21`, local `0xb87e20ed65f459beea067ec2d66b680b2cdb40830c61928859247eb7a72129bf`). The metadata hash covers the compiler settings and the source texts and paths of the contract and everything it imports, so the live build came from a source tree or path layout that is not byte identical to `contracts/src/vendor/StealthSweep7702.sol` at this commit (a comment, a path or a pragma or import difference would be enough). Which of those it was is not established here, because the metadata JSON of the live build is not available. This means the executable code matches the local build, and the hash does not. NEOVERENE: nothing here shows the two sources are semantically equal beyond the identical runtime bytes.

Consequence. `ts/src/delegateGuard.ts` `PINNED_RUNTIME_CODEHASHES.StealthSweep7702` stays the local build hash, so the forge artifact check, the Solidity pin, the `PinnedSweepEntry7702` immutable and the mainnet sweep proof preflight still compare against that local build. The owner approved adding the live runtime hash beside it as `PINNED_RUNTIME_CODEHASHES.StealthSweep7702Mainnet` (`0xbb67a3ebd3c17272e0a7a07a7edb19beac79032cfa114e0037137a51d7d95fad`). A caller that pins `Object.values(PINNED_RUNTIME_CODEHASHES)` therefore accepts the live runtime. The preflight still compares the delegate and the entry immutable to the local build hash unless the caller passes another pin.

Verification status checked 27 Dec 2026: Sourcify `GET /server/v2/contract/1/<address>` returned HTTP 404, and the Etherscan source query returned "Contract source code not verified". So the links above are for lookup, and no row is added to the verified table. Publishing the exact source and metadata of the live build to both services would make the hash comparison complete.

## Verified deployments

No deployed contract named in these docs is verified.

Checked on 25 Dec 2026 for the 14 project and test-support addresses in `ts/e2e/SEPOLIA.md` (StealthSweep7702, PrivateReceive7702, PrivateReceiveModule, TestUSD, SweepPaymaster in three generations, StealthSweepAccount in three generations, StealthSinkBatcher, PrivacyPoolsSink, and the Kernel pieces):

- Sourcify (`GET /server/v2/contract/11155111/<address>`): HTTP 404 for all 14, so no Sourcify match. Measured.
- Etherscan: not confirmed. The check hit an hourly rate limit, so this file makes no Etherscan claim in either direction. Treat every address as unverified until a row below says otherwise.

Rule for this table: a contract goes in only when both an Etherscan link and a Sourcify link exist for the same address on the same chain. `ts/test/docLinks.test.ts` fails the test run if a row has one link without the other, if the two addresses differ, or if an address is not 40 hex characters. Row format:

```
| Contract | Chain | Etherscan | Sourcify |
| --- | --- | --- | --- |
| Name | 11155111 | [Etherscan](https://sepolia.etherscan.io/address/0x<40 hex>#code) | [Sourcify](https://repo.sourcify.dev/contracts/full_match/11155111/0x<40 hex>/) |
```

## What proofs and tests do not cover

See the section of the same name in the README and in `docs/mainnet-sweep-proof.md`. A verified source link would only show that the published source matches the deployed bytecode. It says nothing about whether that source is correct.
