# Private receive for smart accounts and 7702 EOAs

[![ci](https://github.com/siriusthemaster/7702-receive/actions/workflows/ci.yml/badge.svg)](https://github.com/siriusthemaster/7702-receive/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Status: prototype. Not audited. Tested on anvil (`--hardfork prague`) with throwaway keys, and run live on Ethereum Sepolia with test ETH only (see `ts/e2e/SEPOLIA.md`).

This gives a smart account, or an EOA upgraded with EIP-7702, an ERC-6538 stealth meta-address. Payers send to fresh ERC-5564 one-time addresses. A sponsor, bundler or paymaster then sweeps many of those one-time addresses in one transaction. The one-time addresses never need ETH. Funds go either into the account or, to reduce linkage, into a pluggable sink such as a shielded pool deposit.

## Pieces

| File | What it is |
| --- | --- |
| `contracts/src/vendor/StealthSweep7702.sol` | 7702 delegation target for one-time stealth EOAs. Vendored byte for byte from `@ephmoney/stealth-receive` 0.3.0 (branch `feat/0.3.0-sweep`, commit 2c45a3d). `scripts/check-sweep-format.sh` checks for drift. |
| `contracts/src/PrivateReceive7702.sol` | Minimal 7702 delegate for the user's main EOA. `setup()` registers the meta-address in ERC-6538 and sets the fee policy (self-call only). Any sponsor can call `batchSweep()`. |
| `contracts/src/PrivateReceiveModule.sol` | ERC-7579 executor module (type 2). It stores the meta-address and fee policy at install. It registers in ERC-6538 through `executeFromExecutor`, either during install or later with the permissionless `syncRegistry(account)`. `batchSweep(account, ...)` sweeps into the account. |
| `contracts/src/aa/SweepPaymaster.sol` | Hardened ERC-4337 v0.8 paymaster (see "Gasless exit" below). Sponsors only two op shapes: Kernel `execute(batch)` = [`module.batchSweep(sender, ...)`, `feeToken.transfer(paymaster, fee)`], and a 7702 stealth EOA's `StealthSweepAccount.exit`. Per-op cost cap, fee quote, token cap, optional sponsor co-signature with validity window, postOp accounting, strikes. |
| `contracts/src/aa/StealthSweepAccount.sol` | EIP-7702 delegate that makes a one-time stealth EOA an ERC-4337 v0.8 account for one job: `exit` its funds to a signed destination or sink. Validation only checks the signature (no storage writes, ERC-7562 clean). `exit` approves the paymaster for `reserveAmount`, then runs the sweep as a try/catch self-call, so the fee is still pulled in postOp if the sweep fails. Only the EntryPoint can call `exit`. |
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
| `ts/src/exit4337.ts` | Client flow for the gasless exit: scan ERC-5564 scheme 1 and ERC-8441 scheme 3 announcements (via `erc8441-ts`), derive and check the one-time key, sign the 7702 authorization, build and sign the v0.8 UserOperation (local userOpHash with the 7702 initCode override), paymaster data and sponsor co-signature, `handleOps` bundle with the authorization list. |
| `ts/e2e/exit4337.ts` | End to end for the gasless exit, `NETWORK=anvil` (default) or `NETWORK=sepolia` (resumable, demo keys in git-ignored `ts/e2e/.demo-keys.json`). Output: `ts/e2e/exit4337_anvil_output.txt`. |
| `contracts/test/pp/RealProof.t.sol` | No verifier stub: production Privacy Pools `WithdrawalVerifier` / `CommitmentVerifier` with real Groth16 proofs (snarkjs via the 0xbow SDK helpers, ffi). Gasless 7702 exit into the real pool, then a withdrawal to a fresh address and a ragequit to the recovery key. |
| `ts/src/aa.ts` | v0.8 UserOperation builder for a Kernel ECDSA account, the sweep callData, and `handleOps` encoding. |
| `ts/e2e/e2e.ts` | Full local flow, parts A to E (E = real Privacy Pools). Output is in `ts/e2e/e2e_output.txt`. |

## Gasless exit: StealthSweepAccount + hardened SweepPaymaster

Goal: spend what arrived at a one-time stealth address without first sending it ETH for gas, because that funding tx would link the address to whoever paid it.

1. The payer pays a one-time address from an ERC-8441 scheme 3 (ML-KEM-768 + secp256k1) or ERC-5564 scheme 1 meta-address and announces it.
2. The wallet scans with the tracking key, derives the one-time secp256k1 key (`erc8441-ts` `spendKey`, or scheme 1 math) and checks it controls the address.
3. The one-time key signs an EIP-7702 authorization to `StealthSweepAccount` and a v0.8 UserOperation with `sender` = the stealth address, `initCode` = the `0x7702` marker and `callData` = `exit(to, tokens, sweepEth, sink, sinkParams, reserveToken, reserveFor)`.
4. A bundler sends `handleOps` as a type-4 tx carrying that authorization. In validation the account checks only its own signature. The paymaster checks shape, limits, balance, `reserveAmount >= fee` and `callGasLimit >= MIN_STEALTH_CALL_GAS`. In execution the account first approves the paymaster for `reserveAmount`. It then sweeps everything except that reserve to `to` (and settles the sink if any) in a self-call that may fail without undoing the approval. In postOp the paymaster pulls the fee.
5. Token-only receipts use the paymaster. ETH receipts can pay their own prefund (no paymaster), still with no outside funding.

SweepPaymaster hardening:

| Concern | What it does |
| --- | --- |
| Per-sweep limits | `maxCost <= MAX_COST_PER_OP`, `fee >= max(MIN_FEE, maxCost * FEE_PER_ETH / 1e18)`, at most `MAX_TOKENS` tokens per exit, stealth must hold `>= fee` at validation, exact `paymasterAndData` length. |
| Replay | EntryPoint nonce plus the EIP-712 v0.8 userOpHash (chainId, EntryPoint). In signer mode the sponsor signature also covers sender, nonce, initCode, callData, all gas fields, fee, chainId, the paymaster address and a `validUntil`/`validAfter` window. Tests: reused nonce `AA25`, foreign signer `AA34`, changed callData `AA34`, expired window `AA32`. |
| Deposit accounting | One packed slot per op: gas sponsored (the `actualGasCost` passed to postOp, which excludes postOp's own gas), fees collected, ops, failed. A second slot for bad debt and withdrawals. `withdrawFees` cannot exceed what was collected; stray transfers of the fee token are not counted. |
| Griefing | Stealth mode is paid even when the sweep fails: the approval is set first in `exit`, the sweep runs in try/catch, and the fee is pulled in postOp. The paymaster requires `callGasLimit >= 100k` so the approval cannot be starved of gas. If `exit` itself ran out of gas before the approval, the paymaster would be unpaid; that is the residual risk. Only the EntryPoint can call `exit`, and the paymaster only sponsors senders whose code is exactly `0xef0100 || StealthSweepAccount`, so nothing in the same bundle can drain the fee reserve. Kernel mode cannot be paid on revert, so it books bad debt and strikes the sender; after `MAX_STRIKES` the sender is refused. Strikes do not stop Sybils, so public use should run in signer mode (sponsor simulates, then co-signs). |
| EIP-8151 direction | `ecrecover` on `StealthSweep7702`, `StealthSweepAccount` and `SweepPaymaster` is accepted only while the recovered account's raw code is empty or a 7702 designator (`0xef0100 || delegate`). A migrated account whose code is anything else (for example an EIP-1167 proxy, or a single STOP) is rejected, as is a broken signature. The paymaster does not read SIGNER.code during UserOp validation (ERC-7562 OP-041 on a bare EOA). Anyone may call `revokeSigner` in a regular transaction once SIGNER has non-7702 code; validation then reads only the `signerRevoked` flag. Tests: `contracts/test/probe/EcrecoverCodeCheck.t.sol` (Foundry, including `vm.etch` state overrides) and `ts/test/ecrecover-code.test.ts`. |
| ERC-7562 | Checked with the eth-infinitism reference bundler in safe mode (geth `erc7562Tracer`); see `ts/e2e/SEPOLIA.md`. The first Sepolia deployment failed STO-010: approving in validation writes `allowance[sender][paymaster]`, which is not sender-associated. That is fixed. With the current contracts and a **staked** paymaster, all ops pass with 0 violations. The paymaster returns a postOp context and reads `strikes[sender]` and `FEE_TOKEN.balanceOf(sender)`, so unstaked it is rejected (EREP-050, STO-010). It must be staked. The 5 Dec 2026 Sepolia redeploy first left the paymaster unstaked (the demo deployer had 0.049 ETH). Later the same day it was staked with 1 ETH and a 1-day unstake delay (`addStake(86400)`), and a sponsored UserOp was included by the Candide public Sepolia bundler (status 1). Pimlico public accepted the EntryPoint but rejected this 7702 op (AA34 / internal estimate error). Etherspot's public URL needs an API key. Addresses and txs are in `ts/e2e/SEPOLIA.md`. |

Measured (anvil, this run, `ts/e2e/exit4337_anvil_output.txt` and forge):

| Flow | Gas |
| --- | --- |
| Scheme 3 token payment, 7702 exit via paymaster to a fresh address (`handleOps` tx incl. authorization) | 223k |
| Scheme 1 token payment, same via signer-mode paymaster | 231k |
| Scheme 3 ETH payment, self-paid prefund, to a fresh address | 161k |
| 7702 exit via paymaster into the real Privacy Pools USDC pool (forge) | 674k |
| `Entrypoint.relay` withdrawal with real Groth16 verification (forge) | 571k |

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

## leanSPHINCS owner variant (draft, not deployed)

contracts/src/LeanSphincsOwner7702.sol: an EIP-7702 delegate for a one-time stealth EOA whose spending owner is a leanSPHINCS key. The EOA's ECDSA key names the owner once (claim key keccak256(pk), the EIP-8141 rule); after that only a leanSPHINCS signature can sweep or rotate the owner, and ECDSA cannot replace it through this delegate.

- Verifier pinned by code hash: VERIFIER and VERIFIER_CODEHASH are immutables, checked before every call. A verifier replaced at the same address (as the leanSPHINCS set at 0x81a3 was on 11 Dec, ethereum-magicians.org/t/30775/6) makes every PQ call revert and the funds stay. Because both are immutables, they are part of this delegate's own runtime code hash, so pinning the delegate with delegateGuard pins the verifier too.
- Precompiles have no code to pin, so the constructor refuses a zero or empty pin. This variant targets a verifier contract with the EIP-8141 input layout key || msg || pk || sig.
- Limit: until EIP-7851 retires ECDSA (0xef0101), the EOA key can still send transactions or re-delegate. Pair it with SETSELFDELEGATE where available.
- Parameter set: one deployment, one set. `LeanSphincsOwner7702` defaults to the 160-bit set of ethereum/lean-sphincs (b8baf1b: 20-byte hashes, pk 40 B, signature 6772 B, label `leanSPHINCS:160-v1`). `LeanSphincsOwner7702Legacy144` is the explicit opt-in for the 144-bit set (pk 36 B, signature 5646 B, EIP-8141 at 0x81a3 today). Lengths and `PARAM_SET` are immutables, so each set has its own delegate code hash, and the two use different owner slots. EIP-8141 has not assigned a verifier for the 160-bit set yet, so its verifier input layout is provisional.
- Tests: contracts/test/LeanSphincsOwner7702.t.sol (19 tests, mock verifier with the same layout per set).

## What proofs and tests do not cover

No third party review has been done. The Halmos proofs, Foundry invariants and fork runs in this repo are evidence about specific properties under stated models. They are not a guarantee about deployed behaviour.

- **Halmos does not run EIP-7702.** Halmos 0.3.3 does not execute 7702 designators. The delegates are etched as raw code at the account address. `StealthSweep7702` then rejects every ECDSA signature by its own EIP-8151 raw-code rule, so the symbolic proofs cover the self-call and recovery branches and the reject paths. The ECDSA branch and the full drain through `batchSweep` run only in the real-7702 Foundry invariant suites (`contracts/test/invariant/`), which are fuzzing and not proofs. Models and limits: `contracts/test/halmos/*.t.sol`.
- **Invariant runs are bounded.** Fuzzing finds counterexamples. It does not show their absence. A green run says nothing about inputs, call orders or depths it did not reach.
- **Fork runs are one block.** `ts/e2e/forkSweepInvariants.ts` and the mainnet sweep proof harness read a fork at one block. Later token upgrades, blacklists, fee-on-transfer changes or proxy changes are not covered. Only ETH, USDT, USDC and DAI were exercised.
- **No mainnet transaction was made.** The sweep proof harness is read only against mainnet. Mainnet behaviour of the live EIP-7702 path is not measured yet.
- **Sepolia is a test network.** The live runs used test ETH, one demo deployer, and a local or public testnet bundler. Public bundler acceptance of a 7702 sender is partial (see Honest limits). No mainnet bundler, paymaster staking or mempool behaviour was tested.
- **Source verification is not claimed.** No deployed contract is confirmed verified on Etherscan or Sourcify, see `docs/VERIFICATION.md`. Local bytecode checks (`scripts/check-sweep-format.sh`, code hash pins) cover the vendored delegate only.
- **The live mainnet delegate is not hash-identical to the local build.** The mainnet StealthSweep7702 at `0x006419CD2b8FD041eC5C0B77206bE43437b9E433` ([Etherscan](https://etherscan.io/address/0x006419CD2b8FD041eC5C0B77206bE43437b9E433#code), [Sourcify](https://repo.sourcify.dev/contracts/full_match/1/0x006419CD2b8FD041eC5C0B77206bE43437b9E433/), both unverified when checked) has runtime codehash `0xbb67a3eb...7d95fad`, the local build `0xc25037f2...ccffa31`. Only the CBOR metadata hash differs, the executable bytes are equal. The live hash is pinned beside the local build hash as `PINNED_RUNTIME_CODEHASHES.StealthSweep7702Mainnet`. Proofs and invariants here run against the local build, so they say nothing about the metadata of the live one. Detail in `docs/VERIFICATION.md`.
- **Dependencies are trusted.** Kernel v4, EntryPoint v0.8, ERC-6538, ERC-5564, the 0xbow Privacy Pools contracts and verifiers, solady, and Foundry, Halmos and Z3 are used as published. Their correctness is assumed.
- **Not covered by any test here.** Economic attacks on the fee quote, sponsor and bundler collusion beyond the cases listed in Honest limits, chain reorgs, EIP-7702 behaviour changes in later hardforks, side channels in the scanner, and the privacy of the amounts, tokens and timing that stay public.
- **Draft EIPs move.** EIP-7851, EIP-8141 and EIP-8151 are drafts. Vectors and models here follow the text read on the dates in `docs/`, and will go stale when the drafts change.

## Honest limits

- **Sweep linkability.** Sweeping into the account links every one-time address to it on-chain, and batching also links them to each other. Separate sweeps still link each address to the account. The sink path removes the account from the sweep tx. The batched items are still linked to each other by sharing one tx and sponsor. Use one item per tx and random delays if that matters.
- **The sponsor sees the addresses.** Whoever builds or relays a batch learns which one-time addresses belong together, the amounts and the destination (the account, or the sink commitments). In the 4337 path the bundler and paymaster also see the sender account. They can refuse or delay, but they cannot redirect: `to` is signed.
- **Privacy Pools adapter limits.**
  - `contracts/test/pp/RealProof.t.sol` uses the production verifiers and real Groth16 proofs (withdraw to a fresh address, ragequit). The older unit tests in `PrivacyPoolsSink.t.sol` and the anvil e2e part E still use the `AcceptAllVerifier` stub. A live withdrawal on Sepolia additionally needs the 0xbow ASP to approve the deposit's label and a relayer.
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
  - ERC-7562: `ts/src/erc7562.ts` replays the opcode trace of the real `handleOps` tx from the e2e and checks the validation phase (up to `BeforeExecution`) for the factory, account and paymaster. It covers banned opcodes, GAS only before a call, CREATE/CREATE2, calls to codeless addresses, value calls, calls into the EntryPoint, and storage association with the sender (`keccak(sender . x) + n` only; `allowance[sender][x]` is not associated). The run found one real problem: the module's `gasleft()` check in `onInstall` ran inside the factory frame (OP-012). It was removed (see below). It is an offline re-implementation, not a bundler: no staking or reputation rules, no mempool rules, no gas-limit rules, no check of the code-hash change between simulation and inclusion. Seven synthetic unit tests (`ts/test/erc7562.test.ts`) show it flags bad traces. The real-bundler check is in `ts/e2e/erc7562/` (see `ts/e2e/SEPOLIA.md`).
  - Kernel v4 calls `onInstall` before the executor is live, so for Kernel, registry registration happens via `syncRegistry` after deployment. Before that, share the meta-address directly (`st:eth:` URI).
- **Install gas and silent skips.** `onInstall` registers the meta-address in ERC-6538 on a best-effort basis. With `eth_estimateGas` the nested call can be skipped without an error (63/64 gas rule). Policy is always stored, and anyone can finish the registration with `syncRegistry(account)`. An earlier 200k `gasleft()` floor was removed because `GAS` is banned in ERC-7562 validation scope.
- **Settle gas guard.** `sweepToSink` reverts with `SettleOutOfGas` if a settle failed and less than 1/8 of the gas it was given is left. This stops a bundler or estimator from settling on a gas limit where deposits fail silently. 1/8 is an empirical margin (1/63 and 1/16 were not enough for the pool's deep frames), not a proof.
- **Fee tokens.** Fee checks use the balance change of the fee token. Tokens with hooks or rebasing are not supported.
- **Test doubles.** The registry and announcer are local copies at the canonical addresses. `MockAccount7579` is minimal. Kernel v4 (commit c960b42) and EntryPoint v0.8.0 are the real code, vendored by `scripts/vendor.sh`.
- **Gasless exit limits.**
  - Public bundlers accept a 7702 sender only through their `eip7702Auth` field; this repo's bundler is local (a type-4 `handleOps`). The bundler and paymaster see the stealth address, amount and destination. They cannot change `to` (signed in the userOpHash).
  - The fee is the paymaster's quote for `maxCost`, not the gas actually used; there is no rebate.
  - Self-paid ETH exits leave the unused prefund in the stealth address's EntryPoint deposit (withdrawable only by another op).
  - After the exit the address stays delegated to `StealthSweepAccount`; a leaked one-time key can still drain later deposits there.
  - A ragequit from the Privacy Pools clone must be sent by the recovery (stealth) key, which needs gas or a future paymaster mode for it.
  - `FEE_PER_ETH` is an immutable price, not an oracle.
- **Not audited.** Do not use with real funds.

## Run

```
./scripts/vendor.sh                              # clones pinned Kernel v4, EntryPoint v0.8.0, solady, OZ into contracts/lib
./scripts/vendor.sh                               # clones Solidity libs and installs pinned pp-deps from npm
cd contracts && forge build && forge test        # 76 tests (Kernel + EntryPoint via-ir; RealProof uses ffi + the local privacy-pools helpers)
cd ../ts && npm install && npm test              # 20 tests: SDK digest cross-check, ERC-7562 checker, scheme 1/3 exit client
npm run e2e:exit                                 # gasless 7702 + 4337 exit on anvil (scheme 3 and 1, paymaster and self-paid)
NETWORK=sepolia CONFIRM_NETWORK=11155111 SEPOLIA_RPC_URL=... npm run e2e:exit:sepolia   # needs the demo deployer funded
npm run e2e                                      # needs anvil on PATH, spawns its own on a random port
npm run demo:watch8141                           # newHeads watcher to sponsored EIP-8141 sweep on anvil (frame tx checked by local model only, see docs/EIP-8141-sweep-sponsor.md)
npm run proof:dryrun                             # D-107 Option A proof harness: FORK_URL=<rpc> dry run on an anvil mainnet fork; see docs/mainnet-sweep-proof.md
../scripts/check-sweep-format.sh                 # vendored StealthSweep7702 == SDK 0.3.0
```
