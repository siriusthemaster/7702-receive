# Private receive for smart accounts and 7702 EOAs

Status: local prototype. Not audited. Not deployed anywhere. Tested only on anvil (`--hardfork prague`) with throwaway keys.

This gives a smart account, or an EOA upgraded with EIP-7702, an ERC-6538 stealth meta-address. Payers send to fresh ERC-5564 one-time addresses. A sponsor, bundler or paymaster then sweeps many of those one-time addresses in one transaction. The one-time addresses never need ETH. Funds go either into the account or, to reduce linkage, into a pluggable sink such as a shielded pool deposit.

## Pieces

| File | What it is |
| --- | --- |
| `contracts/src/vendor/StealthSweep7702.sol` | 7702 delegation target for one-time stealth EOAs. Vendored byte for byte from `@ephmoney/stealth-receive` 0.3.0 (branch `feat/0.3.0-sweep`, commit 2c45a3d). `scripts/check-sweep-format.sh` checks for drift. |
| `contracts/src/PrivateReceive7702.sol` | Minimal 7702 delegate for the user's main EOA. `setup()` registers the meta-address in ERC-6538 and sets the fee policy (self-call only). Any sponsor can call `batchSweep()`. |
| `contracts/src/PrivateReceiveModule.sol` | ERC-7579 executor module (type 2). It stores the meta-address and fee policy at install. It registers in ERC-6538 through `executeFromExecutor`, either during install or later with the permissionless `syncRegistry(account)`. `batchSweep(account, ...)` sweeps into the account. |
| `contracts/src/aa/SweepPaymaster.sol` | Simple ERC-4337 v0.8 paymaster. It only sponsors `execute(batch)` = [`module.batchSweep(sender, ...)`, `feeToken.transfer(paymaster, >= minFee)`]. Gas is reimbursed in-band from the swept funds. |
| `contracts/src/sinks/IStealthSink.sol` | Pluggable sink interface: `sinkAddress(salt)` and `settle(salt, tokens)`. |
| `contracts/src/sinks/ShieldedPoolSink.sol` | Example adapter. `salt` is a pool commitment, and each commitment gets a CREATE2 deposit forwarder that can only deposit into the pool under that commitment. |
| `contracts/src/StealthSinkBatcher.sol` | Stateless relayer helper. `sweepToSink` uses one salt per item. `sweepMany` sends each item to its own signed destination, for example fresh addresses. |
| `contracts/src/StealthSweepCore.sol` | Shared batch logic, delegation check, fee cap. |
| `ts/src/stealth.ts` | ERC-5564 scheme 1 math. |
| `ts/src/receive.ts` | Scanner, `signSweep` (shared format), `signItems`, `buildBatchSweep` with targets `7702`, `module`, `sink` and `fresh`, plus `quoteFee` and `autoSweepOnce`. |
| `ts/src/aa.ts` | v0.8 UserOperation builder for a Kernel ECDSA account, the sweep callData, and `handleOps` encoding. |
| `ts/e2e/e2e.ts` | Full local flow, parts A to D. Output is in `ts/e2e/e2e_output.txt`. |

## Shared Sweep format (proposal, already matched on both sides)

There is one EIP-712 message for every path that moves funds out of a one-time address. It is the format SDK 0.3.0 already uses in `StealthSweep7702`, and this repo now vendors that contract instead of keeping its own drain contract.

```
Domain: name "EphemeralStealthSweep", version "1", chainId, verifyingContract = the one-time stealth address itself
Sweep(address to,address[] tokens,bool sweepEth,address feeToken,uint256 fee,address feeRecipient,uint256 nonce,uint256 deadline)
call: sweep((address,address[],bool,address,uint256,address,uint256,uint256) s, bytes sig)   sig = r || s || v, low-s
nonce: sweepNonce() in slot keccak256("ephemeral.stealth.sweep7702.nonce") - 1, starts at 0
```

Proposed rules, enforced here and suggested for the SDK docs:

1. `to` is the only destination, whether that is the account, a sink address or a fresh address. No other field changes where funds go.
2. If `fee != 0` and a contract relays the call (module, delegate, batcher), `feeRecipient` must be explicit. With `0x0` the fee would go to the relaying contract. `StealthSweepCore` reverts with `FeeRecipientRequired`.
3. Account-level fees (the `Fee` argument of `batchSweep`, capped by the account policy) are separate from per-item Sweep fees. Sink and fresh flows can only use per-item fees, because the account is not involved.
4. The same 7702 delegation (`0xef0100 || StealthSweep7702`) serves the SDK sponsor path, this module, the 7702 delegate and the batcher. The one-time key signs one format.

`ts/test/stealth.test.ts` checks that `signSweep` digests equal the SDK's `sweep7702Digest` on chains 1, 8453 and 31337.

## Flows

**A. 7702 EOA.** The EOA sends one self type-4 tx: authorization to `PrivateReceive7702` plus `setup(meta, feeCapBps, sponsor)`. A sponsor then sends one type-4 tx whose authorization list holds every new one-time address and whose call is `batchSweep`.

**B. ERC-7579 account, sponsor path.** The same as A, with `module.batchSweep(account, ...)`. The account pays the sponsor through `executeFromExecutor`, under its cap.

**C. ERC-4337 path (Kernel v4 + EntryPoint v0.8).**
1. The UserOperation can be the account's first: initCode = `KernelFactory.deployECDSA(owner, [Install(executor, module, ...)], 0)`.
2. callData = Kernel `execute(batch)`, holding `module.batchSweep` and a USDC transfer back to `SweepPaymaster`.
3. The paymaster fronts gas from its EntryPoint deposit. The account never holds ETH.
4. The local bundler sends `handleOps` as a type-4 tx carrying the one-time 7702 authorizations. Permit items need none.

**D. Sink.** Each one-time key signs `to = sink.sinkAddress(commitment_i)`. `StealthSinkBatcher.sweepToSink` sweeps all of them and settles each into the pool under its own commitment. The user's account appears in neither the calldata nor the logs. A later, unrelated withdrawal from the pool delivers the funds.

## Measured on anvil (this run)

| Flow | Gas | Notes |
| --- | --- | --- |
| A: 3 one-time addresses into a 7702 EOA | 278k | about 93k per address, 3 authorizations |
| B: 4 into a mock 7579 account | 357k | about 89k per address |
| C: one `handleOps` | 707k | deploys Kernel, sweeps 3 via 7702 + 1 via permit, pays the paymaster 0.5 USDC |
| D: 3 into a pool under 3 commitments | 1.63M | most of it is 3 CREATE2 forwarder deploys; minimal clones would cut this |

## Honest limits

- **Sweep linkability.** Sweeping into the account links every one-time address to it on-chain, and batching also links them to each other. Separate sweeps still link each address to the account. The sink path removes the account from the sweep tx. The batched items are still linked to each other by sharing one tx and sponsor. Use one item per tx and random delays if that matters.
- **The sponsor sees the addresses.** Whoever builds or relays a batch learns which one-time addresses belong together, the amounts and the destination (the account, or the sink commitments). In the 4337 path the bundler and paymaster also see the sender account. They can refuse or delay, but they cannot redirect: `to` is signed.
- **A pool only helps if it is a real pool.** `MockShieldedPool` is not private: its withdraw reveals the secret. A real pool must prove membership in zero knowledge, and its anonymity set decides how much the sink helps. The adapter assumes a `deposit(token, amount, commitment)` shape. Each real pool needs its own adapter.
- **Amounts, tokens, senders and timing stay visible.** This is not a mixer.
- **Auto-sweep needs the spend key online.** `autoSweepOnce` signs with the one-time keys, so that process is a hot wallet for incoming stealth funds. Detection needs only the view key.
- **One-time addresses stay delegated after a sweep.** Every later sweep still needs a fresh signature, but a leaked one-time key can drain later deposits.
- **4337 caveats.**
  - EntryPoint v0.8 only carries the sender's own 7702 authorization. The one-time authorizations ride in the bundler's type-4 tx, which only a cooperating (here local) bundler does. Public bundlers support only permit items or one-time addresses that are already delegated.
  - The paymaster is not reviewed against the ERC-7562 validation rules, and no bundler simulation was run.
  - Kernel v4 calls `onInstall` before the executor is live, so for Kernel, registry registration happens via `syncRegistry` after deployment. Before that, share the meta-address directly (`st:eth:` URI).
- **Install gas.** `onInstall` has a 200k gas floor so that `eth_estimateGas` cannot pick a value where registration silently fails. This was found in the e2e.
- **Fee tokens.** Fee checks use the balance change of the fee token. Tokens with hooks or rebasing are not supported.
- **Test doubles.** The registry and announcer are local copies at the canonical addresses. `MockAccount7579` is minimal. Kernel v4 (commit c960b42) and EntryPoint v0.8.0 are the real code, vendored by `scripts/vendor.sh`.
- **Not audited.** Do not use with real funds.

## Run

```
./scripts/vendor.sh                              # clones pinned Kernel v4, EntryPoint v0.8.0, solady, OZ into contracts/lib
cd contracts && forge build && forge test        # 39 tests (Kernel + EntryPoint compiled with via-ir)
cd ../ts && npm install && npm test              # 7 tests, includes the SDK digest cross-check
npm run e2e                                      # needs anvil on PATH, spawns its own on a random port
../scripts/check-sweep-format.sh                 # vendored StealthSweep7702 == SDK 0.3.0
```
