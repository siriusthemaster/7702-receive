# Deployments and source verification

Author: Sirius (@siriusthemaster)

Scope: every deployed contract that this repo's docs name. They are all on Ethereum Sepolia (chain id 11155111), test ETH only. Nothing is deployed to mainnet. Addresses are in `ts/e2e/SEPOLIA.md`.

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
