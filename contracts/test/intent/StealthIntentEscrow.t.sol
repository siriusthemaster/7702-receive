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
        assertEq(target.fillCommitments(intentId), fillCommit);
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

        vm.warp(deadline);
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

        vm.prank(solver2);
        vm.expectRevert(TargetStealthSettlement.AlreadyFilled.selector);
        target.fillEthIntent{value: 1 ether}(bytes32(uint256(1)), stealth, hex"02aa", hex"");
    }
}
