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
   - Solver calls `fillEthIntent` on the target chain, atomically crediting the target `stealthAddress` (or routing directly into `DarkSweepVault` / `eph-relay` forwarder for zero-link gasless claim), emitting an ERC-5564 `Announcement`, and storing an immutable `fillCommitments[intentId]` slot for cross-chain storage proof verification.

## Security Invariants
- **Escrow Solvency:** Contract ETH balance is always >= sum of all active escrowed amounts + active solver bonds.
- **No Double-Settle / No Double-Refund:** Strict finite state machine (`OPEN -> CLAIMED -> SETTLED | REFUNDED`).
- **Target Binding:** A solver filling the wrong stealth address or underpaying `minTargetAmount` cannot produce a valid fill commitment for `intentId`.
- **Unconditional Payer Exit:** After `deadline`, no solver or relayer can block `refundExpired`.

## What Proofs and Tests Do Not Cover
- Foundry tests mock `IFillProofVerifier` with a deterministic commitment oracle; production deployment must plug in a trust-minimized cross-chain verifier (e.g., EIP-4788 / L1-L2 state-root storage proof or canonical bridge message verifier).
- Solver liquidity economics and MEV auction pricing are outside contract scope.
