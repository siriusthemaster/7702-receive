# Changelog

## Unreleased

Fixed

* `StealthIntentEscrow`: added `SETTLEMENT_GRACE_PERIOD` (1 day). `refundExpired` now opens only at `refundAfter(deadline) = deadline + SETTLEMENT_GRACE_PERIOD`, and `settleIntent` reverts with `SettlementWindowClosed` from that same timestamp, so a refund can no longer race a solver whose target-chain fill landed just before `deadline` (Medium, post-merge audit).
* `TargetStealthSettlement`: `fillCommitments` is now `mapping(bytes32 intentId => mapping(bytes32 fillCommitment => bool))`, so a dust, wrong-recipient or foreign-filler fill can no longer occupy the `intentId` slot and brick the real solver's fill (Medium, post-merge audit). Adds `computeFillCommitment`. ABI of the `fillCommitments` getter changed. Not deployed.

Changed

* leanSPHINCS owner variant defaults to the 160-bit set (Magicians 30775). `LeanSphincsOwner7702` now expects the ethereum/lean-sphincs set from commit b8baf1b: 20-byte `PK.seed` and `PK.root` (40-byte pk), 6772-byte signature, `PARAM_SET = keccak256("leanSPHINCS:160-v1")`. Its owner slot is `ephemeral.leansphincs7702.owner.160`.
* The 144-bit set (36-byte pk, 5646-byte signature, EIP-8141 after EIPs PR 12912) moves to `LeanSphincsOwner7702Legacy144`, an explicit opt-in that keeps the original owner slot.
* Shared logic lives in `LeanSphincsOwner7702Base`. `PK_LENGTH`, `SIG_LENGTH` and `INPUT_LENGTH` are immutables instead of constants (same getters), and `PARAM_SET` is new. Both are part of the delegate runtime code hash, so a delegateGuard pin also pins the parameter set.
* `MockLeanSphincsVerifier` takes the pk and signature lengths in its constructor.

Tests

* `forge test`: 152 passed, 1 skipped. `LeanSphincsOwner7702.t.sol` has 19 tests (4 new: 160-bit default, legacy opt-in with its own lengths and code hash, legacy sweep with a 160-bit key rejected, distinct owner slots).

Not deployed. Draft, not audited; leanSPHINCS itself is under audit.
