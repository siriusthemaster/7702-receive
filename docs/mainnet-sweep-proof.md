# Mainnet sweep proof harness (D-107)

Author: Sirius (@siriusthemaster)

Harness for the Gasless Atomic Stealth Sweep (Option A): one EIP-7702 type-4 transaction from a sponsor that carries the one-time stealth key's authorization and a call to `PinnedSweepEntry7702.sweep`. The sponsor pays the gas; the stealth EOA holds no ETH and pays the sponsor a token fee out of the swept balance.

Code: `ts/scripts/mainnet-sweep-proof.ts` (CLI) and `ts/src/sweepProof.ts` (checks and artifact format). Tests: `ts/test/sweepProof.test.ts`.

## What it never does

- It never broadcasts to a public network and never signs anything valid on mainnet. Every client pointed at `MAINNET_RPC` or `FORK_URL` uses `readOnlyTransport`, which refuses `eth_sendRawTransaction`, `eth_sendTransaction`, every signing method and every `anvil_*` or `evm_*` method before a request leaves the process.
- Writes go only to the local anvil fork the script starts on 127.0.0.1 with `--chain-id 31337`. The script checks host and chain id before the first write. Keys in the dry run are throwaway keys from fixed labels.
- The live sweep is signed and sent by Sirius with his own tooling. The harness only reads it back by hash.

Note (27 Dec 2026): the live mainnet StealthSweep7702 at `0x006419CD2b8FD041eC5C0B77206bE43437b9E433` has runtime codehash `0xbb67a3eb...7d95fad`, not the pin below. Its executable bytes equal the local build and only the CBOR metadata hash differs, so `preflight` against that address reports a codehash mismatch by design. See `docs/VERIFICATION.md`.

## Commands (run from `ts/`)

```
MAINNET_RPC=<rpc> [DELEGATE=0x.. ENTRY=0x.. STEALTH=0x.. SPONSOR=0x.. TOKEN=0x..] npm run proof:preflight
FORK_URL=<rpc> [FORK_BLOCK=<n>] [OUT=<path>] npm run proof:dryrun
MAINNET_RPC=<rpc> TX_HASH=0x.. ENTRY=0x.. [OUT=<path>] npm run proof:prove
```

1. `preflight` (read only, chain id must be 1). Checks at the latest block: token code present; `EXTCODEHASH(DELEGATE)` equals the pin `0xc25037f2...ccffa31` (`PINNED_RUNTIME_CODEHASHES.StealthSweep7702`); `ENTRY.DELEGATE_CODEHASH()` equals the same pin; the stealth address has no code (or the designator to `DELEGATE`), a token balance and 0 ETH, and its nonce (the authorization nonce to sign); the sponsor holds at least 200000 gas at `maxFeePerGas`. Inputs not given are listed under `pending`; `ready` is true only when nothing is pending and every check passes. Exit 0 when no check fails.
2. `dryrun` (anvil mainnet fork). Deploys the reviewed delegate and the entry on the fork, sends forked mainnet USDC to a fresh one-time ERC-5564 address, runs `preflight` on the fork through the read-only transport, sends the type-4 sweep, then builds the proof from the tx hash with the same code `prove` uses. It also checks that the proof fails under a different pin and under a different expected chain id. Block timestamps are fixed (fork head plus 12 s per block), so a run at the same `FORK_BLOCK` gives a byte-identical artifact.
3. `prove` (read only). Reads the transaction, receipt and state at the receipt's block and writes the proof. Checks: chain id, type-4, status success, `to` is the entry, `SponsoredSweep` emitted with sponsor equal to `tx.from`, an authorization recovered to the stealth address for the delegate on this chain (or a designator already in place), the designator after the tx, `EXTCODEHASH` of the delegate equals the pin, the entry carries the pin, stealth ETH 0 before and after, stealth token balances 0 after, fee transfer to the sponsor. Exit 0 only when every check passes.

Each command prints one forward-only status line per step to stderr (`src/flowStatus.ts`: a late or duplicate event never moves the line back) and the canonical JSON artifact to stdout and to `OUT`.

## Artifact format

Canonical JSON: keys sorted, bigints as decimal strings, two-space indent, trailing newline. `digest` is keccak256 of the canonical JSON of the object without its `digest` field, so anyone can recompute it. Schemas: `eph.sweep-preflight/v1`, `eph.sweep-proof/v1`, `eph.sweep-dryrun/v1`. Every artifact carries `author` and a `label` that says where the numbers come from.

## Dry run on record

`ts/e2e/mainnet-sweep-proof-dryrun.json`: anvil 1.10.1 mainnet fork at block 26706940, chain id 31337. Label: dry run on a local anvil fork, not mainnet, not devnet. Sweep tx `0xf164c943...e0e687` in local block 26706944: 13 of 13 proof checks pass, gasUsed 161098 (receipt, local fork), receiver 99 USDC, sponsor fee 1 USDC, stealth ETH 0. Mainnet gas for the live sweep: not measured yet.

## Steps for the live proof

1. Deploy `StealthSweep7702` and `PinnedSweepEntry7702(pin)` (Sirius only; not done by this harness).
2. `npm run proof:preflight` with `DELEGATE`, `ENTRY`, `STEALTH`, `SPONSOR` until `ready` is true.
3. Sirius signs the stealth authorization (chain id 1, nonce from the preflight) and the Sweep, and sends the type-4 transaction himself.
4. `npm run proof:prove` with the tx hash; publish the tx hash together with the artifact and its `digest`.

## What proofs and tests do not cover

- The dry run is one anvil fork at one block, with throwaway keys and a freshly deployed copy of the delegate and entry. It shows the harness checks work on that state. It is not a statement about the state of mainnet at any other block.
- `preflight` and `prove` are read only. The harness never sends a mainnet transaction, so mainnet inclusion of the type-4 sweep is not measured yet. Any hash it proves is one Sirius sent with his own tooling.
- The checks cover what is listed above (code hash pin, designator, events, balances). They do not cover token behaviour that changes later, such as upgrades, blacklists or transfer fees, and they were run for ETH, USDT, USDC and DAI only.
- The Halmos proofs and Foundry invariants run against the contracts, not against this script. They model 7702 designators in a limited way, see the README section of the same name and `contracts/test/halmos/*.t.sol`.
- No deployed contract is confirmed verified on Etherscan or Sourcify, see `docs/VERIFICATION.md`.
