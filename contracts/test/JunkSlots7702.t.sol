// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "./Base.t.sol";
import {StealthSweep7702} from "../src/vendor/StealthSweep7702.sol";
import {StealthSweepCore} from "../src/StealthSweepCore.sol";
import {PrivateReceive7702} from "../src/PrivateReceive7702.sol";
import {StealthSweepAccount} from "../src/aa/StealthSweepAccount.sol";

/// @dev A typical earlier 7702 delegate with plain Solidity storage: it leaves values in slot 0..3 and in
/// mapping slots derived from slot 4. EIP-7702 re-delegation does not clear storage, so whatever it wrote
/// stays at the EOA when the EOA delegates to one of ours.
contract LowSlotDelegate {
    address public owner;          // slot 0
    uint256 public nonce;          // slot 1
    uint16 public feeBps;          // slot 2
    address public guardian;       // slot 3
    mapping(address => uint256) public allowance; // slot 4 base

    function dirty() external {
        owner = address(0xdead);
        nonce = type(uint256).max;
        feeBps = type(uint16).max;
        guardian = address(0xbeef);
        allowance[msg.sender] = type(uint256).max;
    }
}

/// ERC-8403 (ethereum/ERCs PR 2375) moves its root to an ERC-7201 slot because an earlier 7702 delegation can
/// leave junk in low slots. Our delegates never use sequential storage: PrivateReceive7702 keeps its policy at
/// POLICY_SLOT, StealthSweep7702 its nonce and recovery at NONCE_SLOT / RECOVERY_SLOT, StealthSweepAccount its
/// recovery at RECOVERY_SLOT, all keccak256(namespace) - 1. These tests show that junk left by a previous
/// delegation changes nothing, and that our delegates never write to the low slots either.
contract JunkSlots7702Test is Base {
    bytes32 constant POLICY_SLOT = bytes32(uint256(keccak256("ephemeral.private.receive7702.policy")) - 1);
    bytes32 constant NONCE_SLOT = bytes32(uint256(keccak256("ephemeral.stealth.sweep7702.nonce")) - 1);
    bytes32 constant RECOVERY_SLOT = bytes32(uint256(keccak256("ephemeral.stealth.sweep7702.recovery")) - 1);
    bytes32 constant ACCT_RECOVERY_SLOT = bytes32(uint256(keccak256("ephemeral.stealth.sweepaccount.recovery")) - 1);

    uint256 constant LOW = 64; // slots 0..63 filled with junk
    bytes32 constant JUNK = bytes32(type(uint256).max);

    PrivateReceive7702 delegateImpl;
    LowSlotDelegate prev;
    uint256 mainPk = 0xA11CE;
    address main;

    function setUp() public {
        _baseSetUp();
        // This file compiles StealthSweep7702 via-ir (it pulls in src/aa), a different runtime from the pinned
        // default-profile build, so put the pinned runtime at the delegate address.
        vm.etch(address(drainImpl), vm.getDeployedCode("out/StealthSweep7702.sol/StealthSweep7702.json"));
        delegateImpl = new PrivateReceive7702(address(drainImpl), address(registry));
        prev = new LowSlotDelegate();
        main = vm.addr(mainPk);
    }

    /// @dev Delegate to LowSlotDelegate and let it write, then fill slots 0..LOW-1 with all-ones (worst case).
    function _dirty(uint256 pk) internal returns (address a) {
        a = vm.addr(pk);
        vm.signAndAttachDelegation(address(prev), pk);
        vm.prank(a);
        LowSlotDelegate(a).dirty();
        for (uint256 i; i < LOW; ++i) vm.store(a, bytes32(i), JUNK);
    }

    function _assertLowSlotsUntouched(address a) internal view {
        for (uint256 i; i < LOW; ++i) assertEq(vm.load(a, bytes32(i)), JUNK, "low slot written by our delegate");
    }

    function test_privateReceive_junkDoesNotLeakIntoPolicy() public {
        _dirty(mainPk);
        vm.signAndAttachDelegation(address(delegateImpl), mainPk);
        PrivateReceive7702 acct = PrivateReceive7702(payable(main));
        // Before setup the policy reads as empty, not as the junk in low slots.
        assertEq(acct.policy().feeCapBps, 0);
        assertEq(acct.policy().sponsor, address(0));
        vm.prank(main);
        acct.setup(meta, 100, address(0));
        assertEq(acct.policy().feeCapBps, 100);
        assertEq(acct.policy().sponsor, address(0));
        assertEq(uint256(vm.load(main, POLICY_SLOT)), 100);
        _assertLowSlotsUntouched(main);
    }

    function test_batchSweep_withJunkOnAccountAndStealths_sameResultAsClean() public {
        _dirty(mainPk);
        vm.signAndAttachDelegation(address(delegateImpl), mainPk);
        vm.prank(main);
        PrivateReceive7702(payable(main)).setup(meta, 100, address(0));

        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](3);
        for (uint256 i; i < 3; ++i) {
            uint256 pk = _stealthPk(i);
            _dirty(pk);
            _fundStealth(pk, 100e6, 0.01 ether); // re-delegates to StealthSweep7702
            assertEq(StealthSweep7702(payable(vm.addr(pk))).sweepNonce(), 0, "junk read as nonce");
            assertEq(StealthSweep7702(payable(vm.addr(pk))).recovery(), address(0), "junk read as recovery");
            d[i] = _item(pk, main, true);
        }
        vm.prank(sponsor);
        PrivateReceive7702(payable(main)).batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(usdc), 3e6));

        // Same numbers as PrivateReceive7702Test.test_batchSweepThreeStealthsOneTx on clean accounts.
        assertEq(usdc.balanceOf(main), 297e6);
        assertEq(usdc.balanceOf(sponsor), 3e6);
        assertEq(main.balance, 0.03 ether);
        for (uint256 i; i < 3; ++i) {
            address s = vm.addr(_stealthPk(i));
            assertEq(usdc.balanceOf(s), 0);
            assertEq(StealthSweep7702(payable(s)).sweepNonce(), 1);
            assertEq(uint256(vm.load(s, NONCE_SLOT)), 1);
            _assertLowSlotsUntouched(s);
        }
        _assertLowSlotsUntouched(main);
    }

    function test_feeCap_stillEnforced_withJunk() public {
        _dirty(mainPk);
        vm.signAndAttachDelegation(address(delegateImpl), mainPk);
        vm.prank(main);
        PrivateReceive7702(payable(main)).setup(meta, 100, address(0));
        uint256 pk = _stealthPk(11);
        _dirty(pk);
        _fundStealth(pk, 100e6, 0);
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
        d[0] = _item(pk, main, false);
        // 1% cap of 100 USDC is 1 USDC; junk 0xffff in a low slot must not raise the cap.
        vm.prank(sponsor);
        vm.expectRevert();
        PrivateReceive7702(payable(main)).batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(usdc), 1e6 + 1));
        // Positive control: exactly the cap goes through.
        vm.prank(sponsor);
        PrivateReceive7702(payable(main)).batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(usdc), 1e6));
        assertEq(usdc.balanceOf(main), 99e6);
        assertEq(usdc.balanceOf(sponsor), 1e6);
    }

    function test_sweepAccount_recoveryIgnoresJunk() public {
        StealthSweepAccount impl = new StealthSweepAccount(address(0xE47));
        uint256 pk = _stealthPk(21);
        address s = _dirty(pk);
        vm.signAndAttachDelegation(address(impl), pk);
        vm.prank(s);
        (bool ok,) = s.call(""); // apply the delegation
        assertTrue(ok);
        assertEq(StealthSweepAccount(payable(s)).recovery(), address(0));
        vm.prank(s);
        StealthSweepAccount(payable(s)).setRecovery(address(0x1234));
        assertEq(StealthSweepAccount(payable(s)).recovery(), address(0x1234));
        assertEq(address(uint160(uint256(vm.load(s, ACCT_RECOVERY_SLOT)))), address(0x1234));
        _assertLowSlotsUntouched(s);
    }

    /// Any single junk slot, anywhere except our own namespaced slots, changes nothing.
    function testFuzz_anyJunkSlot_sweepUnchanged(uint256 slot, bytes32 value) public {
        vm.assume(bytes32(slot) != NONCE_SLOT && bytes32(slot) != RECOVERY_SLOT);
        uint256 pk = _stealthPk(31);
        address s = vm.addr(pk);
        vm.store(s, bytes32(slot), value);
        _fundStealth(pk, 50e6, 0);
        assertEq(StealthSweep7702(payable(s)).sweepNonce(), 0);
        assertEq(StealthSweep7702(payable(s)).recovery(), address(0));
        StealthSweep7702.Sweep memory sw = _sweep(s, main, _tokens1(), false, block.timestamp + 1 hours);
        bytes memory sig = _sign(pk, sw);
        StealthSweep7702(payable(s)).sweep(sw, sig);
        assertEq(usdc.balanceOf(main), 50e6);
        assertEq(StealthSweep7702(payable(s)).sweepNonce(), 1);
        assertEq(vm.load(s, bytes32(slot)), value, "our delegate wrote to a foreign slot");
    }

    /// The slots are fixed constants, so a later version of the same delegate reads the same nonce: re-delegating
    /// from StealthSweep7702 to itself (or a successor using the same namespace) cannot reset replay protection.
    function test_redelegation_keepsOwnNamespacedNonce() public {
        uint256 pk = _stealthPk(41);
        address s = _fundStealth(pk, 10e6, 0);
        StealthSweep7702.Sweep memory sw = _sweep(s, main, _tokens1(), false, block.timestamp + 1 hours);
        StealthSweep7702(payable(s)).sweep(sw, _sign(pk, sw));
        assertEq(StealthSweep7702(payable(s)).sweepNonce(), 1);
        _dirty(pk); // a foreign delegate in between
        vm.signAndAttachDelegation(address(new StealthSweep7702()), pk);
        assertEq(StealthSweep7702(payable(s)).sweepNonce(), 1, "nonce survives a foreign delegation in between");
    }
}
