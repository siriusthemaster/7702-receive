// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "./Base.t.sol";
import {StealthDrain7702} from "../src/StealthDrain7702.sol";
import {StealthSweepCore} from "../src/StealthSweepCore.sol";
import {PrivateReceive7702} from "../src/PrivateReceive7702.sol";

contract PrivateReceive7702Test is Base {
    PrivateReceive7702 delegateImpl;
    uint256 mainPk = 0xA11CE;
    address main;

    function setUp() public {
        _baseSetUp();
        delegateImpl = new PrivateReceive7702(address(drainImpl), address(registry));
        main = vm.addr(mainPk);
        vm.signAndAttachDelegation(address(delegateImpl), mainPk);
        vm.prank(main);
        PrivateReceive7702(payable(main)).setup(meta, 100, address(0)); // 1% cap, any sponsor
    }

    function _acct() internal view returns (PrivateReceive7702) {
        return PrivateReceive7702(payable(main));
    }

    function test_setupRegistersMetaInErc6538() public view {
        assertEq(registry.stealthMetaAddressOf(main, 1), meta);
        assertEq(_acct().policy().feeCapBps, 100);
    }

    function test_setupOnlySelf() public {
        vm.prank(sponsor);
        vm.expectRevert(PrivateReceive7702.OnlySelf.selector);
        _acct().setup(meta, 100, address(0));
    }

    function test_batchSweepThreeStealthsOneTx() public {
        StealthSweepCore.DrainItem[] memory d = new StealthSweepCore.DrainItem[](3);
        for (uint256 i; i < 3; ++i) {
            uint256 pk = _stealthPk(i);
            _fundStealth(pk, 100e6, 0.01 ether);
            d[i] = _item(pk, main, true);
        }
        vm.prank(sponsor);
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(usdc), 3e6)); // exactly 1% of 300
        assertEq(usdc.balanceOf(main), 297e6);
        assertEq(usdc.balanceOf(sponsor), 3e6);
        assertEq(main.balance, 0.03 ether);
        for (uint256 i; i < 3; ++i) {
            address s = vm.addr(_stealthPk(i));
            assertEq(usdc.balanceOf(s), 0);
            assertEq(s.balance, 0);
            assertEq(StealthDrain7702(payable(s)).drainNonce(), 1);
        }
    }

    function test_feeInEth() public {
        uint256 pk = _stealthPk(7);
        _fundStealth(pk, 0, 1 ether);
        StealthSweepCore.DrainItem[] memory d = new StealthSweepCore.DrainItem[](1);
        d[0] = _item(pk, main, true);
        uint256 b = sponsor.balance;
        vm.prank(sponsor);
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(0), 0.01 ether));
        assertEq(sponsor.balance - b, 0.01 ether);
        assertEq(main.balance, 0.99 ether);
    }

    function test_feeAboveCapReverts() public {
        uint256 pk = _stealthPk(1);
        _fundStealth(pk, 100e6, 0);
        StealthSweepCore.DrainItem[] memory d = new StealthSweepCore.DrainItem[](1);
        d[0] = _item(pk, main, false);
        vm.prank(sponsor);
        vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.FeeTooHigh.selector, 2e6, 1e6));
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(usdc), 2e6));
    }

    function test_sponsorAllowlist() public {
        vm.prank(main);
        _acct().setPolicy(100, sponsor);
        uint256 pk = _stealthPk(2);
        _fundStealth(pk, 100e6, 0);
        StealthSweepCore.DrainItem[] memory d = new StealthSweepCore.DrainItem[](1);
        d[0] = _item(pk, main, false);
        address other = makeAddr("other");
        vm.prank(other);
        vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.SponsorNotAllowed.selector, other));
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(usdc), 1e6));
        vm.prank(sponsor);
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(usdc), 1e6));
        assertEq(usdc.balanceOf(main), 99e6);
    }

    function test_policyCapCeiling() public {
        vm.prank(main);
        vm.expectRevert(StealthSweepCore.BadPolicy.selector);
        _acct().setPolicy(2001, address(0));
    }

    function test_sponsorCannotRedirect() public {
        uint256 pk = _stealthPk(3);
        address s = _fundStealth(pk, 100e6, 0);
        bytes memory sig = _drainSig(pk, main, _tokens1(), false, block.timestamp + 1 hours);
        address[] memory t = _tokens1();
        vm.prank(sponsor);
        vm.expectRevert(StealthDrain7702.BadSignature.selector);
        StealthDrain7702(payable(s)).drain(sponsor, t, false, block.timestamp + 1 hours, sig);
    }

    function test_replayReverts() public {
        uint256 pk = _stealthPk(4);
        _fundStealth(pk, 100e6, 0);
        StealthSweepCore.DrainItem[] memory d = new StealthSweepCore.DrainItem[](1);
        d[0] = _item(pk, main, false);
        vm.prank(sponsor);
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(0), 0));
        vm.prank(sponsor);
        vm.expectRevert(StealthDrain7702.BadSignature.selector); // nonce moved, digest changes
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(0), 0));
    }

    function test_expiredReverts() public {
        uint256 pk = _stealthPk(5);
        _fundStealth(pk, 100e6, 0);
        StealthSweepCore.DrainItem[] memory d = new StealthSweepCore.DrainItem[](1);
        d[0] = _item(pk, main, false);
        vm.warp(block.timestamp + 2 hours);
        vm.prank(sponsor);
        vm.expectRevert(StealthDrain7702.Expired.selector);
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(0), 0));
    }

    function test_notDelegatedReverts() public {
        uint256 pk = _stealthPk(6);
        address s = vm.addr(pk);
        usdc.mint(s, 1e6); // never delegated
        StealthSweepCore.DrainItem[] memory d = new StealthSweepCore.DrainItem[](1);
        d[0] = StealthSweepCore.DrainItem(s, _tokens1(), false, block.timestamp + 1, "");
        vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.NotDelegated.selector, s));
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(0), 0));
    }

    function test_permitPathNoDelegationNeeded() public {
        uint256 pk = _stealthPk(8);
        address s = vm.addr(pk);
        usdc.mint(s, 50e6);
        StealthSweepCore.PermitItem[] memory p = new StealthSweepCore.PermitItem[](1);
        p[0] = _permitItem(pk, main, 50e6);
        vm.prank(sponsor);
        _acct().batchSweep(_noDrains(), p, StealthSweepCore.Fee(address(usdc), 0.5e6));
        assertEq(usdc.balanceOf(main), 49.5e6);
        assertEq(usdc.balanceOf(sponsor), 0.5e6);
        assertEq(s.code.length, 0);
    }

    function test_frontRunPermitDoesNotBrick() public {
        uint256 pk = _stealthPk(9);
        address s = vm.addr(pk);
        usdc.mint(s, 50e6);
        StealthSweepCore.PermitItem memory it = _permitItem(pk, main, 50e6);
        usdc.permit(it.stealth, main, it.value, it.deadline, it.v, it.r, it.s); // griefer submits first
        StealthSweepCore.PermitItem[] memory p = new StealthSweepCore.PermitItem[](1);
        p[0] = it;
        _acct().batchSweep(_noDrains(), p, StealthSweepCore.Fee(address(0), 0));
        assertEq(usdc.balanceOf(main), 50e6);
    }

    function test_mixedBatchTwoTokens() public {
        uint256 pk = _stealthPk(10);
        address s = _fundStealth(pk, 10e6, 0);
        dai.mint(s, 5e6);
        address[] memory t = new address[](2);
        t[0] = address(usdc);
        t[1] = address(dai);
        uint256 dl = block.timestamp + 1 hours;
        StealthSweepCore.DrainItem[] memory d = new StealthSweepCore.DrainItem[](1);
        d[0] = StealthSweepCore.DrainItem(s, t, false, dl, _drainSig(pk, main, t, false, dl));
        uint256 pk2 = _stealthPk(11);
        usdc.mint(vm.addr(pk2), 20e6);
        StealthSweepCore.PermitItem[] memory p = new StealthSweepCore.PermitItem[](1);
        p[0] = _permitItem(pk2, main, 20e6);
        _acct().batchSweep(d, p, StealthSweepCore.Fee(address(0), 0));
        assertEq(usdc.balanceOf(main), 30e6);
        assertEq(dai.balanceOf(main), 5e6);
    }

    function testFuzz_feeCap(uint96 amt, uint16 cap, uint96 fee) public {
        cap = uint16(bound(cap, 0, 2000));
        amt = uint96(bound(amt, 1, 1e30));
        vm.prank(main);
        _acct().setPolicy(cap, address(0));
        uint256 pk = _stealthPk(12);
        _fundStealth(pk, amt, 0);
        StealthSweepCore.DrainItem[] memory d = new StealthSweepCore.DrainItem[](1);
        d[0] = _item(pk, main, false);
        uint256 maxFee = uint256(amt) * cap / 10_000;
        vm.prank(sponsor);
        if (fee > maxFee) {
            vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.FeeTooHigh.selector, fee, maxFee));
            _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(usdc), fee));
        } else {
            _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(usdc), fee));
            assertEq(usdc.balanceOf(main) + usdc.balanceOf(sponsor), amt);
        }
    }
}
