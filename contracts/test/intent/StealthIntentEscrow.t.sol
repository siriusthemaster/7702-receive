// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {StealthIntentEscrow, IFillProofVerifier} from "../../src/intent/StealthIntentEscrow.sol";
import {TargetStealthSettlement} from "../../src/intent/TargetStealthSettlement.sol";

contract MockVerifier is IFillProofVerifier {
    mapping(bytes32 => bool) public accepted;

    function setAccepted(bytes32 key, bool ok) external {
        accepted[key] = ok;
    }

    function keyOf(
        bytes32 intentId,
        uint256 targetChainId,
        address stealthAddress,
        bytes32 ephemeralPubKeyHash,
        uint256 minTargetAmount,
        address solver
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(intentId, targetChainId, stealthAddress, ephemeralPubKeyHash, minTargetAmount, solver));
    }

    function verifyFillProof(
        bytes32 intentId,
        uint256 targetChainId,
        address stealthAddress,
        bytes32 ephemeralPubKeyHash,
        uint256 minTargetAmount,
        address solver,
        bytes calldata
    ) external view returns (bool) {
        return accepted[keyOf(intentId, targetChainId, stealthAddress, ephemeralPubKeyHash, minTargetAmount, solver)];
    }
}

/// @notice Malicious payer contract that always reverts on ETH receipt.
contract RevertingPayer {
    StealthIntentEscrow public immutable escrow;

    constructor(StealthIntentEscrow _escrow) {
        escrow = _escrow;
    }

    function open(
        uint256 targetChainId,
        address stealth,
        bytes32 epkHash,
        uint256 minTarget,
        uint64 deadline
    ) external payable returns (bytes32) {
        return escrow.openEthIntent{value: msg.value}(targetChainId, stealth, epkHash, minTarget, deadline);
    }

    function pullPending(address to) external {
        escrow.withdrawPending(to);
    }

    receive() external payable {
        revert("no eth");
    }
}

contract StealthIntentEscrowTest is Test {
    MockVerifier verifier;
    StealthIntentEscrow escrow;
    TargetStealthSettlement target;

    address payer = makeAddr("payer");
    address solver1 = makeAddr("solver1");
    address solver2 = makeAddr("solver2");
    address stealth = makeAddr("stealth");
    uint256 targetChain = 8453; // Base

    function setUp() public {
        verifier = new MockVerifier();
        escrow = new StealthIntentEscrow(verifier, 0.2 ether);
        target = new TargetStealthSettlement();

        vm.deal(payer, 50 ether);
        vm.deal(solver1, 50 ether);
        vm.deal(solver2, 50 ether);
    }

    function test_openClaimFillAndSettle() public {
        bytes memory epk = hex"02aabbccddeeff0011223344556677889900112233445566778899001122334455";
        bytes32 epkHash = keccak256(epk);
        uint64 deadline = uint64(block.timestamp + 1 hours);

        vm.prank(payer);
        bytes32 intentId = escrow.openEthIntent{value: 5 ether}(targetChain, stealth, epkHash, 4.95 ether, deadline);
        assertEq(escrow.totalLockedEth(), 5 ether);

        vm.prank(solver1);
        escrow.claimIntent{value: 0.2 ether}(intentId, 10 minutes);
        assertEq(escrow.totalLockedEth(), 5.2 ether);

        // Target chain fill emits ERC-5564 Announcement and sends ETH to stealth
        vm.prank(solver1);
        bytes32 fillCommit = target.fillEthIntent{value: 4.95 ether}(intentId, stealth, epk, hex"01");
        assertEq(fillCommit, target.computeFillCommitment(intentId, stealth, epkHash, 4.95 ether, solver1));
        assertTrue(target.fillCommitments(intentId, fillCommit));
        assertEq(stealth.balance, 4.95 ether);

        // Origin chain settlement releases escrow + bond to solver1
        verifier.setAccepted(verifier.keyOf(intentId, targetChain, stealth, epkHash, 4.95 ether, solver1), true);
        uint256 beforeSolver1 = solver1.balance;
        escrow.settleIntent(intentId, solver1, hex"");
        assertEq(solver1.balance - beforeSolver1, 5.2 ether);
        assertEq(escrow.totalLockedEth(), 0);
    }

    function test_revertingPayerCannotDoSHonestSecondSolverAndCanWithdrawSlashedBond() public {
        RevertingPayer badPayer = new RevertingPayer(escrow);
        vm.deal(address(badPayer), 10 ether);

        bytes32 epkHash = keccak256("epk2");
        uint64 deadline = uint64(block.timestamp + 1 hours);

        bytes32 intentId = badPayer.open{value: 3 ether}(targetChain, stealth, epkHash, 2.9 ether, deadline);

        // Solver 1 claims with 0.25 ether bond, then abandons
        vm.prank(solver1);
        escrow.claimIntent{value: 0.25 ether}(intentId, 5 minutes);

        // Before claimExpiry, solver2 cannot steal settlement
        verifier.setAccepted(verifier.keyOf(intentId, targetChain, stealth, epkHash, 2.9 ether, solver2), true);
        vm.expectRevert(StealthIntentEscrow.UnauthorizedSolver.selector);
        escrow.settleIntent(intentId, solver2, hex"");

        // After claimExpiry, solver2 settles cleanly even though payer reverts on ETH receipt!
        vm.warp(block.timestamp + 6 minutes);
        uint256 beforeSolver2 = solver2.balance;
        escrow.settleIntent(intentId, solver2, hex"");

        assertEq(solver2.balance - beforeSolver2, 3 ether);
        assertEq(escrow.pendingWithdrawals(address(badPayer)), 0.25 ether);
        assertEq(escrow.totalLockedEth(), 0.25 ether);

        // Bad payer can still pull slashed bond to an EOA recipient
        address rescueTo = makeAddr("rescueTo");
        badPayer.pullPending(rescueTo);
        assertEq(rescueTo.balance, 0.25 ether);
        assertEq(escrow.pendingWithdrawals(address(badPayer)), 0);
        assertEq(escrow.totalLockedEth(), 0);
    }

    function test_refundExpiredAndFallbackForRevertingPayer() public {
        RevertingPayer badPayer = new RevertingPayer(escrow);
        vm.deal(address(badPayer), 5 ether);

        bytes32 epkHash = keccak256("epk3");
        uint64 deadline = uint64(block.timestamp + 30 minutes);
        bytes32 intentId = badPayer.open{value: 2 ether}(targetChain, stealth, epkHash, 1.9 ether, deadline);

        vm.prank(solver1);
        escrow.claimIntent{value: 0.2 ether}(intentId, 10 minutes);

        // Refund stays locked at the deadline and throughout the settlement grace period.
        vm.warp(deadline);
        vm.expectRevert(StealthIntentEscrow.NotExpired.selector);
        escrow.refundExpired(intentId);
        vm.warp(escrow.refundAfter(deadline) - 1);
        vm.expectRevert(StealthIntentEscrow.NotExpired.selector);
        escrow.refundExpired(intentId);

        vm.warp(escrow.refundAfter(deadline));
        escrow.refundExpired(intentId);

        assertEq(escrow.pendingWithdrawals(address(badPayer)), 2.2 ether);
        assertEq(escrow.totalLockedEth(), 2.2 ether);

        address rescueTo = makeAddr("refundRescue");
        badPayer.pullPending(rescueTo);
        assertEq(rescueTo.balance, 2.2 ether);
        assertEq(escrow.totalLockedEth(), 0);
    }

    function test_validatesTargetChainAndClaimWindowOverflow() public {
        bytes32 epkHash = keccak256("epk4");
        uint64 deadline = uint64(block.timestamp + 1 hours);

        // targetChainId == 0 rejected
        vm.prank(payer);
        vm.expectRevert(StealthIntentEscrow.InvalidTargetChain.selector);
        escrow.openEthIntent{value: 1 ether}(0, stealth, epkHash, 1 ether, deadline);

        // targetChainId == block.chainid rejected
        vm.prank(payer);
        vm.expectRevert(StealthIntentEscrow.InvalidTargetChain.selector);
        escrow.openEthIntent{value: 1 ether}(block.chainid, stealth, epkHash, 1 ether, deadline);

        vm.prank(payer);
        bytes32 intentId = escrow.openEthIntent{value: 1 ether}(targetChain, stealth, epkHash, 1 ether, deadline);

        // claimWindow == 0 rejected
        vm.prank(solver1);
        vm.expectRevert(StealthIntentEscrow.InvalidClaimWindow.selector);
        escrow.claimIntent{value: 0.2 ether}(intentId, 0);

        // claimWindow == type(uint64).max clamps cleanly to deadline without overflow
        vm.prank(solver1);
        escrow.claimIntent{value: 0.2 ether}(intentId, type(uint64).max);
        (,,,,,,, uint64 claimExpiry,,,) = escrow.intents(intentId);
        assertEq(claimExpiry, deadline);
    }

    function test_targetSettlementValidationAndNoDoubleFill() public {
        vm.prank(solver1);
        vm.expectRevert(TargetStealthSettlement.InvalidIntentId.selector);
        target.fillEthIntent{value: 1 ether}(bytes32(0), stealth, hex"02aa", hex"");

        vm.prank(solver1);
        vm.expectRevert(TargetStealthSettlement.EmptyEphemeralPubKey.selector);
        target.fillEthIntent{value: 1 ether}(bytes32(uint256(1)), stealth, hex"", hex"");

        vm.prank(solver1);
        target.fillEthIntent{value: 1 ether}(bytes32(uint256(1)), stealth, hex"02aa", hex"");

        // A different solver filling the same intent is a distinct commitment and is not blocked.
        vm.prank(solver2);
        target.fillEthIntent{value: 1 ether}(bytes32(uint256(1)), stealth, hex"02aa", hex"");

        // The same solver replaying the identical fill is rejected.
        vm.prank(solver1);
        vm.expectRevert(TargetStealthSettlement.AlreadyFilled.selector);
        target.fillEthIntent{value: 1 ether}(bytes32(uint256(1)), stealth, hex"02aa", hex"");
    }

    // ---------------------------------------------------------------------
    // Regression: Medium 1, solver fill vs. refundExpired race at deadline.
    // ---------------------------------------------------------------------

    function _openClaimed(bytes32 epkHash, uint64 deadline) internal returns (bytes32 intentId) {
        vm.prank(payer);
        intentId = escrow.openEthIntent{value: 5 ether}(targetChain, stealth, epkHash, 4.95 ether, deadline);
        vm.prank(solver1);
        escrow.claimIntent{value: 0.2 ether}(intentId, 10 minutes);
    }

    function test_regression_refundCannotRaceSettlementProofDuringGracePeriod() public {
        bytes memory epk = hex"02aabb";
        bytes32 epkHash = keccak256(epk);
        uint64 deadline = uint64(block.timestamp + 1 hours);
        bytes32 intentId = _openClaimed(epkHash, deadline);

        // Solver fills on the target chain right before the deadline.
        vm.warp(deadline - 1);
        vm.prank(solver1);
        bytes32 c = target.fillEthIntent{value: 4.95 ether}(intentId, stealth, epk, hex"01");
        assertTrue(target.fillCommitments(intentId, c));
        verifier.setAccepted(verifier.keyOf(intentId, targetChain, stealth, epkHash, 4.95 ether, solver1), true);

        // Anyone calling refundExpired at or after deadline is rejected while the proof is in flight.
        address griefer = makeAddr("griefer");
        vm.warp(deadline);
        vm.prank(griefer);
        vm.expectRevert(StealthIntentEscrow.NotExpired.selector);
        escrow.refundExpired(intentId);

        vm.warp(deadline + escrow.SETTLEMENT_GRACE_PERIOD() - 1);
        vm.prank(griefer);
        vm.expectRevert(StealthIntentEscrow.NotExpired.selector);
        escrow.refundExpired(intentId);

        // The proof lands inside the grace period and the solver is paid escrow + bond.
        uint256 before = solver1.balance;
        escrow.settleIntent(intentId, solver1, hex"");
        assertEq(solver1.balance - before, 5.2 ether);

        // Refund after settlement is impossible (terminal state).
        vm.warp(escrow.refundAfter(deadline));
        vm.expectRevert(StealthIntentEscrow.InvalidStatus.selector);
        escrow.refundExpired(intentId);
        assertEq(escrow.totalLockedEth(), 0);
    }

    function test_regression_settlementClosesExactlyWhenRefundOpens() public {
        bytes32 epkHash = keccak256("epk-grace");
        uint64 deadline = uint64(block.timestamp + 1 hours);
        bytes32 intentId = _openClaimed(epkHash, deadline);
        verifier.setAccepted(verifier.keyOf(intentId, targetChain, stealth, epkHash, 4.95 ether, solver1), true);

        // Last second of the grace period: settlement allowed, refund locked.
        vm.warp(escrow.refundAfter(deadline) - 1);
        vm.expectRevert(StealthIntentEscrow.NotExpired.selector);
        escrow.refundExpired(intentId);
        uint256 snap = vm.snapshotState();
        escrow.settleIntent(intentId, solver1, hex"");
        vm.revertToState(snap);

        // First second after the grace period: settlement closed, refund allowed.
        vm.warp(escrow.refundAfter(deadline));
        vm.expectRevert(StealthIntentEscrow.SettlementWindowClosed.selector);
        escrow.settleIntent(intentId, solver1, hex"");
        uint256 before = payer.balance;
        escrow.refundExpired(intentId);
        assertEq(payer.balance - before, 5.2 ether);
        assertEq(escrow.totalLockedEth(), 0);
    }

    function test_regression_unclaimedIntentSettlesDuringGraceAndRefundsAfter() public {
        bytes32 epkHash = keccak256("epk-open");
        uint64 deadline = uint64(block.timestamp + 1 hours);
        vm.prank(payer);
        bytes32 intentId = escrow.openEthIntent{value: 2 ether}(targetChain, stealth, epkHash, 1.9 ether, deadline);
        verifier.setAccepted(verifier.keyOf(intentId, targetChain, stealth, epkHash, 1.9 ether, solver2), true);

        vm.warp(deadline + 30 minutes);
        uint256 snap = vm.snapshotState();
        uint256 before = solver2.balance;
        escrow.settleIntent(intentId, solver2, hex"");
        assertEq(solver2.balance - before, 2 ether);
        vm.revertToState(snap);

        vm.warp(escrow.refundAfter(deadline));
        vm.expectRevert(StealthIntentEscrow.SettlementWindowClosed.selector);
        escrow.settleIntent(intentId, solver2, hex"");
        before = payer.balance;
        escrow.refundExpired(intentId);
        assertEq(payer.balance - before, 2 ether);
    }

    function test_refundAfterDoesNotOverflowForMaxDeadline() public view {
        assertEq(escrow.refundAfter(type(uint64).max), uint256(type(uint64).max) + 1 days);
        assertEq(escrow.SETTLEMENT_GRACE_PERIOD(), 1 days);
    }

    function testFuzz_refundAndSettlementWindowsAreDisjoint(uint64 deadline, uint64 ts) public {
        deadline = uint64(bound(deadline, block.timestamp + 1, type(uint64).max));
        bytes32 epkHash = keccak256("epk-fuzz");
        vm.prank(payer);
        bytes32 intentId = escrow.openEthIntent{value: 1 ether}(targetChain, stealth, epkHash, 1 ether, deadline);
        verifier.setAccepted(verifier.keyOf(intentId, targetChain, stealth, epkHash, 1 ether, solver1), true);
        vm.warp(ts);

        uint256 refundAt = uint256(deadline) + 1 days;
        if (ts < refundAt) {
            vm.expectRevert(StealthIntentEscrow.NotExpired.selector);
            escrow.refundExpired(intentId);
            if (ts >= deadline) {
                // Inside the grace period the settlement path is still open.
                escrow.settleIntent(intentId, solver1, hex"");
            }
        } else {
            vm.expectRevert(StealthIntentEscrow.SettlementWindowClosed.selector);
            escrow.settleIntent(intentId, solver1, hex"");
            escrow.refundExpired(intentId);
        }
    }

    // ---------------------------------------------------------------------
    // Regression: Medium 2, intentId dust / wrong-recipient fill griefing.
    // ---------------------------------------------------------------------

    function test_regression_wrongRecipientAndDustFillsCannotBrickRealFill() public {
        bytes memory epk = hex"02aabbccddeeff0011223344556677889900112233445566778899001122334455";
        bytes32 epkHash = keccak256(epk);
        uint64 deadline = uint64(block.timestamp + 1 hours);
        bytes32 intentId = _openClaimed(epkHash, deadline);
        address griefer = makeAddr("fillGriefer");
        address wrongStealth = makeAddr("wrongStealth");
        vm.deal(griefer, 20 ether);

        // Griefer front-runs with a dust fill to the correct stealth address.
        vm.prank(griefer);
        bytes32 dust = target.fillEthIntent{value: 1}(intentId, stealth, epk, hex"01");
        // Griefer fills the full amount to a wrong stealth address.
        vm.prank(griefer);
        bytes32 wrong = target.fillEthIntent{value: 4.95 ether}(intentId, wrongStealth, epk, hex"01");
        // Griefer pays the right amount to the right address, but is not the solver.
        vm.prank(griefer);
        bytes32 foreign = target.fillEthIntent{value: 4.95 ether}(intentId, stealth, epk, hex"01");

        // The real solver's fill still succeeds.
        vm.prank(solver1);
        bytes32 real = target.fillEthIntent{value: 4.95 ether}(intentId, stealth, epk, hex"01");

        assertTrue(dust != real && wrong != real && foreign != real);
        assertTrue(target.fillCommitments(intentId, dust));
        assertTrue(target.fillCommitments(intentId, wrong));
        assertTrue(target.fillCommitments(intentId, foreign));
        assertTrue(target.fillCommitments(intentId, real));
        assertEq(real, target.computeFillCommitment(intentId, stealth, epkHash, 4.95 ether, solver1));
        // The recipient received the griefer dust plus the real fill and the griefer's correct-address fill.
        assertEq(stealth.balance, 4.95 ether + 1 + 4.95 ether);

        // Origin settlement for the real solver proceeds normally.
        verifier.setAccepted(verifier.keyOf(intentId, targetChain, stealth, epkHash, 4.95 ether, solver1), true);
        uint256 before = solver1.balance;
        escrow.settleIntent(intentId, solver1, hex"");
        assertEq(solver1.balance - before, 5.2 ether);
    }

    function test_regression_identicalFillReplayRejectedButOtherIntentUnaffected() public {
        bytes memory epk = hex"02cc";
        vm.prank(solver1);
        bytes32 c1 = target.fillEthIntent{value: 1 ether}(bytes32(uint256(7)), stealth, epk, hex"");
        vm.prank(solver1);
        vm.expectRevert(TargetStealthSettlement.AlreadyFilled.selector);
        target.fillEthIntent{value: 1 ether}(bytes32(uint256(7)), stealth, epk, hex"");

        // Same parameters under another intentId are independent.
        vm.prank(solver1);
        bytes32 c2 = target.fillEthIntent{value: 1 ether}(bytes32(uint256(8)), stealth, epk, hex"");
        assertTrue(c1 != c2);
        assertFalse(target.fillCommitments(bytes32(uint256(7)), c2));
        assertTrue(target.fillCommitments(bytes32(uint256(8)), c2));
    }

    function testFuzz_griefFillsNeverBlockRealFill(
        address griefStealth,
        uint96 griefAmount,
        address griefer,
        bytes32 griefEpk
    ) public {
        vm.assume(griefStealth != address(0) && griefer != address(0) && griefer != solver1);
        vm.assume(griefAmount > 0);
        vm.assume(griefStealth.code.length == 0 && uint160(griefStealth) > 0xff);
        vm.assume(griefStealth != stealth || griefAmount != 4.95 ether || griefEpk != keccak256(hex"02dd"));
        bytes memory epk = hex"02dd";
        bytes32 intentId = keccak256("grief-fuzz");

        vm.deal(griefer, griefAmount);
        vm.prank(griefer);
        target.fillEthIntent{value: griefAmount}(intentId, griefStealth, abi.encodePacked(griefEpk), hex"");

        vm.prank(solver1);
        bytes32 real = target.fillEthIntent{value: 4.95 ether}(intentId, stealth, epk, hex"");
        assertTrue(target.fillCommitments(intentId, real));
    }
}
