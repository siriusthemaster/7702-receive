# Private receive for smart accounts and 7702 EOAs

Status: prototype. Not audited. Tested on anvil (`--hardfork prague`) with throwaway keys, and run live on Ethereum Sepolia with test ETH only (see `ts/e2e/SEPOLIA.md`).

This gives a smart account, or an EOA upgraded with EIP-7702, an ERC-6538 stealth meta-address. Payers send to fresh ERC-5564 one-time addresses. A sponsor, bundler or paymaster then sweeps many of those one-time addresses in one transaction. The one-time addresses never need ETH. Funds go either into the account or, to reduce linkage, into a pluggable sink such as a shielded pool deposit.

## Pieces

| File | What it is |
| --- | --- |
| `contracts/src/vendor/StealthSweep7702.sol` | 7702 delegation target for one-time stealth EOAs. Vendored byte for byte from `@ephmoney/stealth-receive` 0.3.0 (branch `feat/0.3.0-sweep`, commit 2c45a3d). `scripts/check-sweep-format.sh` checks for drift. |
| `contracts/src/PrivateReceive7702.sol` | Minimal 7702 delegate for the user's main EOA. `setup()` registers the meta-address in ERC-6538 and sets the fee policy (self-call only). Any sponsor can call `batchSweep()`. |
| `contracts/src/PrivateReceiveModule.sol` | ERC-7579 executor module (type 2). It stores the meta-address and fee policy at install. It registers in ERC-6538 through `executeFromExecutor`, either during install or later with the permissionless `syncRegistry(account)`. `batchSweep(account, ...)` sweeps into the account. |
| `contracts/src/aa/SweepPaymaster.sol` | Simple ERC-4337 v0.8 paymaster. It only sponsors `execute(batch)` = [`module.batchSweep(sender, ...)`, `feeToken.transfer(paymaster, >= minFee)`]. Gas is reimbursed in-band from the swept funds. |
| `contracts/src/sinks/IStealthSink.sol` | Pluggable sink interface: `sinkAddress(bytes params)` and `settle(bytes params, address[] tokens)`. `params` is adapter specific. |
| `contracts/src/sinks/CloneSink.sol` | Base for clone sinks. Each payment gets an EIP-1167-style minimal proxy (solady `LibClone.cloneDeterministic` with immutable args) at a CREATE2 address derived from `params`. Anyone can `deploy(params)` it. |
| `contracts/src/sinks/PrivacyPoolsSink.sol` | **Real adapter for 0xbow Privacy Pools.** `params = abi.encode(uint256 precommitment, address recovery)`. The clone calls the real `Entrypoint.deposit` (ETH or ERC-20) under that precommitment. |
| `contracts/test/legacy/ShieldedPoolSinkNaive.sol` | The old full-contract forwarder against a mock pool. Kept only as the gas baseline. |
| `contracts/src/StealthSinkBatcher.sol` | Stateless relayer helper. `sweepToSink` takes one `params` per item and settles each in a try/catch, so one griefed deposit cannot block the batch. `sweepMany` sends each item to its own signed destination, for example fresh addresses. |
| `contracts/lib/pp` | Copy of `packages/contracts/src` from the local privacy-pools repo (branch `feat/stealth-withdrawals`, commit e93fc5a). `scripts/vendor-pp.sh` recreates it and the git-ignored `pp-deps`. The repo itself was only read. |
| `ts/src/erc7562.ts` | Offline ERC-7562 validation-scope check over an anvil opcode trace (see Limits for what it covers). |
| `contracts/src/StealthSweepCore.sol` | Shared batch logic, delegation check, fee cap. |
| `ts/src/stealth.ts` | ERC-5564 scheme 1 math. |
| `ts/src/receive.ts` | Scanner, `signSweep` (shared format), `signItems`, `buildBatchSweep` with targets `7702`, `module`, `sink` and `fresh`, plus `quoteFee` and `autoSweepOnce`. |
| `ts/src/aa.ts` | v0.8 UserOperation builder for a Kernel ECDSA account, the sweep callData, and `handleOps` encoding. |
| `ts/e2e/e2e.ts` | Full local flow, parts A to E (E = real Privacy Pools). Output is in `ts/e2e/e2e_output.txt`. |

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

**D. Sink.** Each one-time key signs `to = sink.sinkAddress(params_i)`. `StealthSinkBatcher.sweepToSink` sweeps all of them and settles each into the pool under its own commitment. The user's account appears in neither the calldata nor the logs. A later, unrelated withdrawal from the pool delivers the funds.

**E. Real Privacy Pools.**
1. For each payment the wallet makes a note: `nullifier`, `secret`, `precommitment = Poseidon(nullifier, secret)`. It signs `to = PrivacyPoolsSink.sinkAddress(abi.encode(precommitment, recovery))`.
2. The sweep moves the funds to a per-payment clone. `settle` deploys the clone if needed and calls `flush()`. The clone calls the real `Entrypoint.deposit(asset, value, precommitment)` (or the payable ETH version).
3. The pool computes `commitment = Poseidon(value_after_fee, label, precommitment)`. The e2e recomputes it from the wallet's own `(nullifier, secret)` and checks it matches the on-chain `Deposited` event.
4. The pool's depositor is the clone. `recovery` is set to the one-time stealth address, so only the key that owned the payment can `ragequit` the note back or `refund` a stuck balance. The clone address is deterministic from `params`, so nobody else can steer it.
5. Withdrawal later goes through the pool's normal flow (`Entrypoint.relay` with a ZK proof). Forge shows a note withdrawing through `relay` with the test verifier.

## Measured on anvil (this run)

| Flow | Gas | Notes |
| --- | --- | --- |
| A: 3 one-time addresses into a 7702 EOA | 278k | about 93k per address, 3 authorizations |
| B: 4 into a mock 7579 account | 357k | about 89k per address |
| C: one `handleOps` | 707k | deploys Kernel, sweeps 3 via 7702 + 1 via permit, pays the paymaster 0.5 USDC |
| D: 3 into a mock pool, before (full forwarder contracts) | 1.63M | forge, same flow: 1,691,682 |
| D: 3 into a mock pool, after (minimal clones) | 609k | forge, same flow: 649,830. About 62% less |
| E: 3 USDC notes into the real Privacy Pools USDC pool | 1.32M | 441k per payment, including the pool's own Poseidon and Merkle insert |
| E: 1 ETH payment into the real ETH pool | 488k | pool keeps 0.99 ETH after the 1% vetting fee |

Clone code size is 137 bytes (45-byte proxy plus 92 bytes of immutable args) against about 1 KB for the full forwarder. Most of the saving is the smaller CREATE2 deploy (200 gas per byte of code). The "before" row is the same sink logic against the mock pool, since the old forwarder never targeted the real pool.

## Honest limits

- **Sweep linkability.** Sweeping into the account links every one-time address to it on-chain, and batching also links them to each other. Separate sweeps still link each address to the account. The sink path removes the account from the sweep tx. The batched items are still linked to each other by sharing one tx and sponsor. Use one item per tx and random delays if that matters.
- **The sponsor sees the addresses.** Whoever builds or relays a batch learns which one-time addresses belong together, the amounts and the destination (the account, or the sink commitments). In the 4337 path the bundler and paymaster also see the sender account. They can refuse or delay, but they cannot redirect: `to` is signed.
- **Privacy Pools adapter limits.**
  - The e2e and forge tests use the repo's `AcceptAllVerifier` stub (copied from privacy-pools tests), so no ZK proofs are generated or checked. Real withdrawals need the real circuits, an ASP root and a relayer.
  - Privacy comes from the pool's anonymity set at withdrawal time. A fresh local pool has an anonymity set of the few deposits made here. On a live pool, Privacy Pools' association set provider (ASP) can also decline to approve a deposit, in which case the note can only be ragequit to `recovery`.
  - There is a 1% vetting fee on every deposit (read from the Entrypoint at deposit time). The wallet must account for it when it computes the note value.
  - Precommitment front-running: if someone else deposits under the same precommitment, the pool rejects the second one. A griefer can learn the precommitment from the signed sweep. `settle` is wrapped in try/catch, the funds stay in the clone, and `recovery` can `refund` them (`test_griefedPrecommitmentLeavesFundsRecoverable`). The wallet then retries with a new precommitment.
  - The depositor of record is the clone, not the user. If the user later wants to ragequit, only `recovery` (the one-time stealth key) can trigger it, and that key is publicly linked to the payer's payment.
  - Items in one `sweepToSink` tx share a block, sponsor and fee path. Deposits from the same batch are linkable by timing. Use one item per tx if that matters.
  - Native-asset pools are supported through `Entrypoint.deposit(precommitment)`. Only assets that have a pool are accepted (`UnknownPool` otherwise).
- **Mock pool is not private.** `MockShieldedPool` (the old test double) reveals the secret on withdraw. It only exists as the gas baseline.
- **Amounts, tokens, senders and timing stay visible.** This is not a mixer.
- **Auto-sweep needs the spend key online.** `autoSweepOnce` signs with the one-time keys, so that process is a hot wallet for incoming stealth funds. Detection needs only the view key.
- **One-time addresses stay delegated after a sweep.** Every later sweep still needs a fresh signature, but a leaked one-time key can drain later deposits.
- **4337 caveats.**
  - EntryPoint v0.8 only carries the sender's own 7702 authorization. The one-time authorizations ride in the bundler's type-4 tx, which only a cooperating (here local) bundler does. Public bundlers support only permit items or one-time addresses that are already delegated.
  - ERC-7562: `ts/src/erc7562.ts` replays the opcode trace of the real `handleOps` tx from the e2e and checks the validation phase (up to `BeforeExecution`) for the factory, account and paymaster. It covers banned opcodes, GAS only before a call, CREATE/CREATE2, calls to codeless addresses, value calls, calls into the EntryPoint, and storage association with the sender (including nested mappings). The run found one real problem: the module's `gasleft()` check in `onInstall` ran inside the factory frame (OP-012). It was removed (see below). It is an offline re-implementation, not a bundler: no staking or reputation rules, no mempool rules, no gas-limit rules, no check of the code-hash change between simulation and inclusion. Seven synthetic unit tests (`ts/test/erc7562.test.ts`) show it flags bad traces. Run a real bundler's simulation before any production claim.
  - Kernel v4 calls `onInstall` before the executor is live, so for Kernel, registry registration happens via `syncRegistry` after deployment. Before that, share the meta-address directly (`st:eth:` URI).
- **Install gas and silent skips.** `onInstall` registers the meta-address in ERC-6538 on a best-effort basis. With `eth_estimateGas` the nested call can be skipped without an error (63/64 gas rule). Policy is always stored, and anyone can finish the registration with `syncRegistry(account)`. An earlier 200k `gasleft()` floor was removed because `GAS` is banned in ERC-7562 validation scope.
- **Settle gas guard.** `sweepToSink` reverts with `SettleOutOfGas` if a settle failed and less than 1/8 of the gas it was given is left. This stops a bundler or estimator from settling on a gas limit where deposits fail silently. 1/8 is an empirical margin (1/63 and 1/16 were not enough for the pool's deep frames), not a proof.
- **Fee tokens.** Fee checks use the balance change of the fee token. Tokens with hooks or rebasing are not supported.
- **Test doubles.** The registry and announcer are local copies at the canonical addresses. `MockAccount7579` is minimal. Kernel v4 (commit c960b42) and EntryPoint v0.8.0 are the real code, vendored by `scripts/vendor.sh`.
- **Not audited.** Do not use with real funds.

## Run

```
./scripts/vendor.sh                              # clones pinned Kernel v4, EntryPoint v0.8.0, solady, OZ into contracts/lib
./scripts/vendor-pp.sh                           # copies Privacy Pools deps from /workspace/vit/privacy-pools (read only)
cd contracts && forge build && forge test        # 47 tests (Kernel + EntryPoint compiled with via-ir)
cd ../ts && npm install && npm test              # 14 tests: SDK digest cross-check + ERC-7562 checker
npm run e2e                                      # needs anvil on PATH, spawns its own on a random port
../scripts/check-sweep-format.sh                 # vendored StealthSweep7702 == SDK 0.3.0
```
