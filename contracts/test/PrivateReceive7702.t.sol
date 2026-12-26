// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "./Base.t.sol";
import {StealthSweep7702} from "../src/vendor/StealthSweep7702.sol";
import {StealthSweepCore} from "../src/StealthSweepCore.sol";
import {PrivateReceive7702} from "../src/PrivateReceive7702.sol";
import {EXPECTED_RUNTIME_CODEHASH} from "../src/vendor/StealthSweep7702CodeHash.sol";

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
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](3);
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
            assertEq(StealthSweep7702(payable(s)).sweepNonce(), 1);
        }
    }

    function test_feeInEth() public {
        uint256 pk = _stealthPk(7);
        _fundStealth(pk, 0, 1 ether);
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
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
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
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
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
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
        _fundStealth(pk, 100e6, 0);
        StealthSweepCore.SweepItem memory it = _item(pk, main, false);
        it.sweep.to = sponsor; // tamper
        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.BadSignature.selector);
        StealthSweep7702(payable(it.stealth)).sweep(it.sweep, it.sig);
    }

    function test_wrongDestinationRefusedByAccount() public {
        uint256 pk = _stealthPk(13);
        _fundStealth(pk, 1e6, 0);
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
        d[0] = _item(pk, sponsor, false); // validly signed, but for another destination
        vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.WrongDestination.selector, d[0].stealth, sponsor));
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(0), 0));
    }

    function test_stealthFeeNeedsExplicitRecipient() public {
        uint256 pk = _stealthPk(14);
        address s = _fundStealth(pk, 10e6, 0);
        StealthSweep7702.Sweep memory sw = _sweep(s, main, _tokens1(), false, block.timestamp + 1 hours);
        sw.feeToken = address(usdc);
        sw.fee = 1e6;
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
        d[0] = StealthSweepCore.SweepItem(s, sw, _sign(pk, sw));
        vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.FeeRecipientRequired.selector, s));
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(0), 0));
        sw.feeRecipient = sponsor;
        d[0] = StealthSweepCore.SweepItem(s, sw, _sign(pk, sw));
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(0), 0));
        assertEq(usdc.balanceOf(sponsor), 1e6);
        assertEq(usdc.balanceOf(main), 9e6);
    }

    function test_replayReverts() public {
        uint256 pk = _stealthPk(4);
        _fundStealth(pk, 100e6, 0);
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
        d[0] = _item(pk, main, false);
        vm.prank(sponsor);
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(0), 0));
        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.BadNonce.selector); // nonce moved
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(0), 0));
    }

    function test_expiredReverts() public {
        uint256 pk = _stealthPk(5);
        _fundStealth(pk, 100e6, 0);
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
        d[0] = _item(pk, main, false);
        vm.warp(block.timestamp + 2 hours);
        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.Expired.selector);
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(0), 0));
    }

    function test_notDelegatedReverts() public {
        uint256 pk = _stealthPk(6);
        address s = vm.addr(pk);
        usdc.mint(s, 1e6); // never delegated
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
        d[0] = StealthSweepCore.SweepItem(s, _sweep(address(drainImpl), main, _tokens1(), false, block.timestamp + 1), "");
        vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.NotDelegated.selector, s));
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(0), 0));
    }

    /// The delegate address keeps its place in the 0xef0100 designator, but the code behind it changes.
    function test_changedDelegateCodeReverts() public {
        // Put the pinned default-profile build at the delegate address before the account pins it.
        vm.etch(address(drainImpl), vm.getDeployedCode("out/StealthSweep7702.sol/StealthSweep7702.json"));
        delegateImpl = new PrivateReceive7702(address(drainImpl), address(registry));
        vm.signAndAttachDelegation(address(delegateImpl), mainPk);
        assertEq(_acct().SWEEP_IMPL_CODEHASH(), EXPECTED_RUNTIME_CODEHASH);

        uint256 pk = _stealthPk(15);
        address s = _fundStealth(pk, 100e6, 1 ether);
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
        d[0] = _item(pk, main, true);

        bytes memory other = hex"00"; // STOP: a call to it would succeed and move nothing
        vm.etch(address(drainImpl), other);
        vm.expectRevert(
            abi.encodeWithSelector(
                StealthSweepCore.DelegateCodeHashMismatch.selector, keccak256(other), EXPECTED_RUNTIME_CODEHASH
            )
        );
        vm.prank(sponsor);
        _acct().batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(0), 0));
        assertEq(usdc.balanceOf(s), 100e6);
        assertEq(s.balance, 1 ether);
    }

    function test_permitPathNoDelegationNeeded() public {
        uint256 pk = _stealthPk(8);
        address s = vm.addr(pk);
        usdc.mint(s, 50e6);
        StealthSweepCore.PermitItem[] memory p = new StealthSweepCore.PermitItem[](1);
        p[0] = _permitItem(pk, main, 50e6);
        vm.prank(main);
        _acct().batchSweep(_noDrains(), p, StealthSweepCore.Fee(address(0), 0));
        assertEq(usdc.balanceOf(main), 50e6);
        assertEq(s.code.length, 0);
    }

    function test_high02_permissionlessPermitPullReverts() public {
        // Victim has a pre-existing ERC-20 allowance to main EOA.
        address victim = makeAddr("victim");
        address attacker = makeAddr("attacker");
        usdc.mint(victim, 100e6);
        vm.prank(victim);
        usdc.approve(main, 100e6);

        // Unauthenticated attacker supplies garbage permit signature hoping try/catch swallows it
        // and transferFrom pulls victim's allowance to extract feeCapBps.
        StealthSweepCore.PermitItem[] memory p = new StealthSweepCore.PermitItem[](1);
        p[0] = StealthSweepCore.PermitItem({
            stealth: victim,
            token: address(usdc),
            value: 100e6,
            deadline: block.timestamp + 1 hours,
            v: 27,
            r: bytes32(0),
            s: bytes32(0)
        });
        vm.prank(attacker);
        vm.expectRevert(PrivateReceive7702.PermitNeedsAccount.selector);
        _acct().batchSweep(_noDrains(), p, StealthSweepCore.Fee(address(usdc), 1e6));
        assertEq(usdc.balanceOf(victim), 100e6);
        assertEq(usdc.balanceOf(attacker), 0);
        assertEq(usdc.balanceOf(main), 0);
    }

    function test_frontRunPermitDoesNotBrick() public {
        uint256 pk = _stealthPk(9);
        address s = vm.addr(pk);
        usdc.mint(s, 50e6);
        StealthSweepCore.PermitItem memory it = _permitItem(pk, main, 50e6);
        usdc.permit(it.stealth, main, it.value, it.deadline, it.v, it.r, it.s); // griefer submits first
        StealthSweepCore.PermitItem[] memory p = new StealthSweepCore.PermitItem[](1);
        p[0] = it;
        vm.prank(main);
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
        StealthSweep7702.Sweep memory sw = _sweep(s, main, t, false, block.timestamp + 1 hours);
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
        d[0] = StealthSweepCore.SweepItem(s, sw, _sign(pk, sw));
        uint256 pk2 = _stealthPk(11);
        usdc.mint(vm.addr(pk2), 20e6);
        StealthSweepCore.PermitItem[] memory p = new StealthSweepCore.PermitItem[](1);
        p[0] = _permitItem(pk2, main, 20e6);
        vm.prank(main);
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
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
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
