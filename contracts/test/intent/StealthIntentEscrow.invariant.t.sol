// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {StealthIntentEscrow, IFillProofVerifier} from "../../src/intent/StealthIntentEscrow.sol";

contract AlwaysValidVerifier is IFillProofVerifier {
    function verifyFillProof(bytes32, uint256, address, bytes32, uint256, address, bytes calldata)
        external
        pure
        returns (bool)
    {
        return true;
    }
}

contract EscrowHandler is Test {
    StealthIntentEscrow public immutable escrow;
    bytes32[] public intentIds;
    address public immutable payer;
    address public immutable solver1;
    address public immutable solver2;

    constructor(StealthIntentEscrow _escrow) {
        escrow = _escrow;
        payer = address(0x1001);
        solver1 = address(0x1002);
        solver2 = address(0x1003);
    }

    function open(uint96 amount, uint32 ttl) external {
        amount = uint96(bound(amount, 0.01 ether, 5 ether));
        ttl = uint32(bound(ttl, 60, 7200));
        vm.deal(payer, amount);
        vm.prank(payer);
        bytes32 id = escrow.openEthIntent{value: amount}(
            8453,
            address(0x1004),
            keccak256(abi.encode(intentIds.length)),
            amount,
            uint64(block.timestamp + ttl)
        );
        intentIds.push(id);
    }

    function claim(uint256 idxSeed) external {
        if (intentIds.length == 0) return;
        bytes32 id = intentIds[idxSeed % intentIds.length];
        (,,,,,, uint64 deadline,,,, StealthIntentEscrow.IntentStatus st) = escrow.intents(id);
        if (st != StealthIntentEscrow.IntentStatus.OPEN || block.timestamp >= deadline) return;
        vm.deal(solver1, 0.2 ether);
        vm.prank(solver1);
        escrow.claimIntent{value: 0.2 ether}(id, 300);
    }

    function settle(uint256 idxSeed, bool useSolver2) external {
        if (intentIds.length == 0) return;
        bytes32 id = intentIds[idxSeed % intentIds.length];
        (,,,,,,, uint64 claimExpiry,,, StealthIntentEscrow.IntentStatus st) = escrow.intents(id);
        if (st != StealthIntentEscrow.IntentStatus.OPEN && st != StealthIntentEscrow.IntentStatus.CLAIMED) return;
        address s = useSolver2 ? solver2 : solver1;
        if (st == StealthIntentEscrow.IntentStatus.CLAIMED && useSolver2 && block.timestamp < claimExpiry) {
            vm.warp(claimExpiry);
        }
        escrow.settleIntent(id, s, hex"");
    }

    function withdrawPending() external {
        uint256 amt = escrow.pendingWithdrawals(payer);
        if (amt == 0) return;
        vm.prank(payer);
        escrow.withdrawPending(payer);
    }

    function refund(uint256 idxSeed) external {
        if (intentIds.length == 0) return;
        bytes32 id = intentIds[idxSeed % intentIds.length];
        (,,,,,, uint64 deadline,,,, StealthIntentEscrow.IntentStatus st) = escrow.intents(id);
        if (st != StealthIntentEscrow.IntentStatus.OPEN && st != StealthIntentEscrow.IntentStatus.CLAIMED) return;
        uint256 refundAt = escrow.refundAfter(deadline);
        if (block.timestamp < refundAt) vm.warp(refundAt);
        escrow.refundExpired(id);
    }
}

contract StealthIntentEscrowInvariantTest is Test {
    StealthIntentEscrow escrow;
    EscrowHandler handler;

    function setUp() public {
        escrow = new StealthIntentEscrow(new AlwaysValidVerifier(), 0.2 ether);
        handler = new EscrowHandler(escrow);
        targetContract(address(handler));
    }

    function invariant_escrowSolvency() public view {
        assertGe(address(escrow).balance, escrow.totalLockedEth());
    }
}
