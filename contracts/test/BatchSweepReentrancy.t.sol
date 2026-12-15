// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "./Base.t.sol";
import {StealthSweep7702} from "../src/vendor/StealthSweep7702.sol";
import {StealthSweepCore} from "../src/StealthSweepCore.sol";
import {PrivateReceive7702} from "../src/PrivateReceive7702.sol";
import {PrivateReceiveModule} from "../src/PrivateReceiveModule.sol";
import {MockAccount7579} from "./mocks/MockAccount7579.sol";

/// @dev Token-shaped contract that calls back into a target once, from transfer / transferFrom,
/// and records what happened to that nested call.
contract CallbackToken {
    address public target;
    bytes public data;
    bool public armed;
    bool public called;
    bool public innerOk;
    bytes public innerRet;

    function arm(address t, bytes calldata d) external {
        target = t;
        data = d;
        armed = true;
    }

    function balanceOf(address) external pure returns (uint256) {
        return 1;
    }

    function permit(address, address, uint256, uint256, uint8, bytes32, bytes32) external {}

    function transfer(address, uint256) external returns (bool) {
        _hook();
        return true;
    }

    function transferFrom(address, address, uint256) external returns (bool) {
        _hook();
        return true;
    }

    function _hook() private {
        if (!armed) return;
        armed = false;
        called = true;
        (innerOk, innerRet) = target.call(data);
    }
}

/// @notice batchSweep must not be re-enterable while its balance measurement is open, on both
/// pull paths (permits[] and drains[]) and on both entry points (EIP-7702 delegate, ERC-7579 module).
contract BatchSweepReentrancyTest is Base {
    uint16 constant CAP = 2000; // 20%
    uint256 constant SWEPT = 100e6;

    PrivateReceive7702 delegateImpl;
    uint256 mainPk = 0xA11CE;
    address main;

    PrivateReceiveModule module;
    MockAccount7579 acct;

    CallbackToken cb;
    uint256 attackerStealthPk = uint256(keccak256("attacker stealth"));

    function setUp() public {
        _baseSetUp();
        delegateImpl = new PrivateReceive7702(address(drainImpl), address(registry));
        main = vm.addr(mainPk);
        vm.signAndAttachDelegation(address(delegateImpl), mainPk);
        vm.prank(main);
        PrivateReceive7702(payable(main)).setup(meta, CAP, address(0));

        module = new PrivateReceiveModule(address(drainImpl), address(registry));
        address owner = makeAddr("owner");
        acct = new MockAccount7579(owner);
        vm.prank(owner);
        acct.installModule(2, address(module), abi.encode(meta, CAP, address(0)));

        cb = new CallbackToken();
    }

    // ----- helpers -----

    function _victimDrains(uint256 seed, address to) internal returns (StealthSweepCore.SweepItem[] memory d) {
        uint256 pk = _stealthPk(seed);
        _fundStealth(pk, SWEPT, 0);
        d = new StealthSweepCore.SweepItem[](1);
        d[0] = _item(pk, to, false);
    }

    /// @dev A drain from a stealth EOA the sponsor controls; its only token is the callback token.
    function _callbackDrain(address to) internal returns (StealthSweepCore.SweepItem[] memory d) {
        address s = vm.addr(attackerStealthPk);
        vm.signAndAttachDelegation(address(drainImpl), attackerStealthPk);
        address[] memory t = new address[](1);
        t[0] = address(cb);
        StealthSweep7702.Sweep memory sw = _sweep(s, to, t, false, block.timestamp + 1 hours);
        d = new StealthSweepCore.SweepItem[](1);
        d[0] = StealthSweepCore.SweepItem(s, sw, _sign(attackerStealthPk, sw));
    }

    function _callbackPermit() internal view returns (StealthSweepCore.PermitItem[] memory p) {
        p = new StealthSweepCore.PermitItem[](1);
        p[0] = StealthSweepCore.PermitItem(address(0xBEEF), address(cb), 1, block.timestamp + 1 hours, 0, 0, 0);
    }

    function _fees() internal view returns (uint256) {
        return usdc.balanceOf(sponsor) + usdc.balanceOf(address(cb));
    }

    function _assertInnerRejected() internal view {
        assertTrue(cb.called(), "callback did not run");
        assertFalse(cb.innerOk(), "nested batchSweep succeeded");
        assertEq(bytes4(cb.innerRet()), StealthSweepCore.Reentrancy.selector, "not the Reentrancy error");
    }

    // ----- EIP-7702 delegate, permits[] path -----

    function _arm7702() internal {
        StealthSweepCore.SweepItem[] memory d = _victimDrains(1, main);
        cb.arm(main, abi.encodeCall(PrivateReceive7702.batchSweep, (d, _noPermits(), StealthSweepCore.Fee(address(usdc), 20e6))));
    }

    function test_7702_permits_feeStaysUnderCap() public {
        _arm7702();
        vm.prank(sponsor);
        try PrivateReceive7702(payable(main)).batchSweep(_noDrains(), _callbackPermit(), StealthSweepCore.Fee(address(usdc), 16e6)) {} catch {}
        assertLe(_fees(), SWEPT * CAP / 10_000);
    }

    function test_7702_permits_nestedCallRejected() public {
        _arm7702();
        vm.prank(sponsor);
        PrivateReceive7702(payable(main)).batchSweep(_noDrains(), _callbackPermit(), StealthSweepCore.Fee(address(0), 0));
        _assertInnerRejected();
    }

    // ----- EIP-7702 delegate, drains[] path -----

    function test_7702_drains_feeStaysUnderCap() public {
        _arm7702();
        StealthSweepCore.SweepItem[] memory outer = _callbackDrain(main);
        vm.prank(sponsor);
        try PrivateReceive7702(payable(main)).batchSweep(outer, _noPermits(), StealthSweepCore.Fee(address(usdc), 16e6)) {} catch {}
        assertLe(_fees(), SWEPT * CAP / 10_000);
    }

    function test_7702_drains_nestedCallRejected() public {
        _arm7702();
        StealthSweepCore.SweepItem[] memory outer = _callbackDrain(main);
        vm.prank(sponsor);
        PrivateReceive7702(payable(main)).batchSweep(outer, _noPermits(), StealthSweepCore.Fee(address(0), 0));
        _assertInnerRejected();
    }

    // ----- ERC-7579 module, drains[] path (permits[] there already need msg.sender == account) -----

    function _armModule() internal {
        StealthSweepCore.SweepItem[] memory d = _victimDrains(2, address(acct));
        cb.arm(
            address(module),
            abi.encodeCall(PrivateReceiveModule.batchSweep, (address(acct), d, _noPermits(), StealthSweepCore.Fee(address(usdc), 20e6)))
        );
    }

    function test_module_drains_feeStaysUnderCap() public {
        _armModule();
        StealthSweepCore.SweepItem[] memory outer = _callbackDrain(address(acct));
        vm.prank(sponsor);
        try module.batchSweep(address(acct), outer, _noPermits(), StealthSweepCore.Fee(address(usdc), 16e6)) {} catch {}
        assertLe(_fees(), SWEPT * CAP / 10_000);
    }

    function test_module_drains_nestedCallRejected() public {
        _armModule();
        StealthSweepCore.SweepItem[] memory outer = _callbackDrain(address(acct));
        vm.prank(sponsor);
        module.batchSweep(address(acct), outer, _noPermits(), StealthSweepCore.Fee(address(0), 0));
        _assertInnerRejected();
    }

    // ----- the lock is released after each call -----

    function test_sequentialBatchSweepsInOneTxStillWork() public {
        StealthSweepCore.SweepItem[] memory d1 = _victimDrains(3, main);
        StealthSweepCore.SweepItem[] memory d2 = _victimDrains(4, main);
        vm.prank(sponsor);
        PrivateReceive7702(payable(main)).batchSweep(d1, _noPermits(), StealthSweepCore.Fee(address(usdc), 20e6));
        vm.prank(sponsor);
        PrivateReceive7702(payable(main)).batchSweep(d2, _noPermits(), StealthSweepCore.Fee(address(usdc), 20e6));
        assertEq(usdc.balanceOf(main), 160e6);
        assertEq(usdc.balanceOf(sponsor), 40e6);
    }
}
