# Cross-Chain Private Intent Settlement (L2 -> Target Stealth Address + Gasless eph-relay Claim)

## Problem Statement
Users holding liquidity on L2s (Arbitrum, Base, Optimism, Scroll) cannot pay an ENS name or ERC-5564 stealth meta-address on Ethereum L1 (or another L2) without bridging publicly, linking their L2 origin wallet to the target address, and manually funding gas on the fresh stealth address.

## Architecture
1. **Origin Chain Escrow (`StealthIntentEscrow.sol`)**:
   - Payer resolves recipient's ENS or ERC-5564 stealth meta-address locally, derives a fresh target-chain `stealthAddress` and `ephemeralPubKey`, and opens a time-bounded intent locking origin funds.
   - Solvers bond collateral to reserve execution (`claimIntent`) or race to fill on the target chain.
   - Settlement (`settleIntent`) releases escrowed origin funds to the solver only when `IFillProofVerifier` verifies that the exact `intentId`, `stealthAddress`, `ephemeralPubKeyHash`, and `minTargetAmount` were filled on the target chain.
   - If the intent expires unfilled, the payer unconditionally recovers origin funds (`refundExpired`), plus any slashed bond from a defaulting solver.
2. **Target Chain Settlement (`TargetStealthSettlement.sol`)**:
   - Solver calls `fillEthIntent` on the target chain, atomically crediting the target `stealthAddress` (or routing directly into `DarkSweepVault` / `eph-relay` forwarder for zero-link gasless claim), emitting an ERC-5564 `Announcement`, and storing an immutable `fillCommitments[intentId][fillCommitment]` flag for cross-chain storage proof verification.

## Security Invariants
- **Escrow Solvency:** Contract ETH balance is always >= sum of all active escrowed amounts + active solver bonds.
- **No Double-Settle / No Double-Refund:** Strict finite state machine (`OPEN -> CLAIMED -> SETTLED | REFUNDED`).
- **Target Binding:** A solver filling the wrong stealth address or underpaying `minTargetAmount` cannot produce a valid fill commitment for `intentId`.
- **Unconditional Payer Exit:** Once `refundAfter(deadline) = deadline + SETTLEMENT_GRACE_PERIOD` is reached, no solver or relayer can block `refundExpired` for an unsettled intent.
- **Settlement Grace Period:** `settleIntent` is accepted while `block.timestamp < deadline + SETTLEMENT_GRACE_PERIOD` (1 day) and reverts with `SettlementWindowClosed` from then on. `refundExpired` reverts with `NotExpired` before `refundAfter(deadline) = deadline + SETTLEMENT_GRACE_PERIOD`. The two windows are disjoint and adjacent, so a solver that filled at or before `deadline` has the whole grace period to land its proof and no refund can race it. The payer exit stays unconditional once the grace period ends.
- **No Fill Slot Griefing:** fills are recorded under `(intentId, fillCommitment)`, and the commitment binds `intentId`, target chain id, stealth address, ephemeral key hash, amount and solver. A fill with a wrong recipient, a dust amount or another filler writes a different key and cannot make the real solver's fill revert with `AlreadyFilled`. Only an identical replay is rejected.
- **Verifier Duties:** `IFillProofVerifier` must prove that the recorded fill's target-chain timestamp is at or before the intent `deadline`, and must prove the specific `(intentId, fillCommitment)` slot for the expected stealth address, ephemeral key, amount of at least `minTargetAmount`, and solver. Because several commitments can exist per `intentId`, a proof over a griefing fill must not settle.

## What Proofs and Tests Do Not Cover
- Foundry tests mock `IFillProofVerifier` with a deterministic commitment oracle; production deployment must plug in a trust-minimized cross-chain verifier (e.g., EIP-4788 / L1-L2 state-root storage proof or canonical bridge message verifier).
- Solver liquidity economics and MEV auction pricing are outside contract scope.
