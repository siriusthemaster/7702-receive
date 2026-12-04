# Private receive for smart accounts and 7702 EOAs

Status: local prototype. Not audited. Not deployed anywhere. Tested only on anvil (`--hardfork prague`) with throwaway keys.

Give a smart account, or an EOA upgraded with EIP-7702, an ERC-6538 stealth meta-address. Payers send to fresh ERC-5564 one-time addresses. A sponsor then sweeps many of those one-time addresses into the account in one transaction and is paid back out of the swept funds, under a cap the account set. The one-time addresses never need ETH.

## Pieces

| File | What it is |
| --- | --- |
| `contracts/src/StealthDrain7702.sol` | 7702 delegation target for a one-time stealth EOA. `drain(to, tokens, eth, deadline, sig)` moves full balances to `to`, only with an EIP-712 `Drain` signed by the one-time key. Nonce in a namespaced slot. |
| `contracts/src/PrivateReceive7702.sol` | Minimal 7702 delegate for the user's main EOA. `setup()` registers the meta-address in ERC-6538 and sets the fee policy (self-call only). `batchSweep()` can be called by any sponsor. |
| `contracts/src/PrivateReceiveModule.sol` | ERC-7579 executor module (type 2). `onInstall` registers the meta-address in ERC-6538 through `executeFromExecutor`. `batchSweep(account, ...)` sweeps into the account and pays the sponsor from the account. |
| `contracts/src/StealthSweepCore.sol` | Shared batch logic, delegation check, fee cap. |
| `ts/src/stealth.ts` | ERC-5564 scheme 1 math (derive, check with view key, one-time private key). |
| `ts/src/receive.ts` | Scanner, `signDrain`, `buildBatchSweep` (signs one 7702 authorization per new one-time address and puts them all in one type-4 tx), `quoteFee`, `autoSweepOnce`. |
| `ts/e2e/e2e.ts` | Full local flow on anvil. Output in `ts/e2e/e2e_output.txt`. |

## Flow

1. Account setup. A 7702 EOA sends one self type-4 tx: authorization to `PrivateReceive7702` plus `setup(meta, feeCapBps, sponsor)`. A 7579 account installs `PrivateReceiveModule` with `abi.encode(meta, feeCapBps, sponsor)`.
2. Payer reads the meta-address from ERC-6538, derives a one-time address, pays it, and announces on the ERC-5564 announcer.
3. Receiver scans announcements with the view key and derives the one-time keys with the spend key.
4. For each one-time address the receiver signs (a) a 7702 authorization to `StealthDrain7702` and (b) a `Drain` with `to = account`.
5. Sponsor sends one type-4 tx: authorization list = all one-time addresses, call = `batchSweep`. Fee is checked against the swept amount of the fee token and the account's cap (hard ceiling 20%), and an optional sponsor allowlist.

ERC-2612 permit items are also supported. They need no 7702 delegation of the one-time address, but cannot move ETH. In the module, permit items are accepted only when the account itself calls (for example inside an ERC-4337 UserOperation paid by a paymaster), because the permit names the module as spender and does not fix the destination. In the 7702 delegate the spender is the account itself, so any sponsor may relay them.

## ERC-4337 vs 7702 sponsor

- 7702 sponsor (built and tested): one type-4 tx carries every one-time authorization. This is the main path.
- ERC-4337 (partly): a 4337 account can call `batchSweep` from its own UserOperation and let a paymaster pay. EntryPoint v0.8 only carries the sender's own 7702 authorization, so first-time delegation of one-time addresses still needs a type-4 tx from some sponsor, unless they are permit-only tokens. Not tested against a real EntryPoint or bundler.

## Measured on anvil

- 3 one-time addresses into a 7702 EOA, USDC + ETH, 3 new authorizations: about 260k gas in one tx, about 87k per address.
- 4 one-time addresses into a 7579 account, USDC: about 333k gas, about 83k per address.
- One-time addresses needed 0 ETH. Sponsor fee taken from swept USDC under the cap.

## Honest limits

- Sweep linkability. Batching many one-time addresses into one account in one tx publicly links all of them to that account and to each other. Stealth hides who receives at payment time; the sweep reveals it afterwards. Sweeping each address separately, at different times, still links each one to the account. Sweeping to a fresh address or into a shielded pool is the only way to keep the link broken, and that is not built here.
- The sponsor sees the addresses. Whoever builds or relays the batch learns which one-time addresses belong to the account, the amounts, and the destination, before it lands on-chain. A sponsor can also choose not to relay (censorship), but cannot redirect funds: each `Drain` is signed for one destination.
- Amounts, tokens, senders and timing stay visible on-chain. This is not a mixer and funds are not pooled.
- Auto-sweep needs the spend key online. `autoSweepOnce` signs with the one-time keys, so the process holding `pSpend` is a hot wallet for incoming stealth funds. Detection alone needs only the view key.
- One-time addresses stay delegated to `StealthDrain7702` after the sweep. That is harmless while the key is safe, since every drain needs a fresh signature, but a leaked one-time key can still drain anything sent there later.
- Fee checks use the account's balance change of the fee token during the call. Fee tokens with transfer hooks or rebasing are not supported.
- The registry and announcer in the e2e are local copies placed at the canonical addresses. `MockAccount7579` is a minimal 7579-shaped account, not Safe, Kernel or Nexus. Real module registries and installation flows are not tested.
- Not audited. Do not use with real funds.

## Run

```
cd contracts && forge build && forge test        # 23 tests
cd ../ts && npm install && npm test              # 6 tests
npm run e2e                                      # needs anvil on PATH, spawns its own on a random port
```
