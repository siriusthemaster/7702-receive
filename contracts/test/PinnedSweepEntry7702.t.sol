// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "./Base.t.sol";
import {StealthSweep7702} from "../src/vendor/StealthSweep7702.sol";
import {EXPECTED_RUNTIME_CODEHASH} from "../src/vendor/StealthSweep7702CodeHash.sol";
import {PinnedSweepEntry7702} from "../src/PinnedSweepEntry7702.sol";

/// Unit tests for the sponsor entry used by the D-106 fork e2e (ts/e2e/fork7702-8141.ts).
contract PinnedSweepEntry7702Test is Base {
    PinnedSweepEntry7702 entry;
    address receiver = makeAddr("receiver");

    function setUp() public {
        _baseSetUp();
        entry = new PinnedSweepEntry7702(EXPECTED_RUNTIME_CODEHASH);
    }

    function _feeSweep(uint256 pk, uint256 fee) internal view returns (StealthSweep7702.Sweep memory sw, bytes memory sig) {
        sw = _sweep(vm.addr(pk), receiver, _tokens1(), false, block.timestamp + 1 hours);
        sw.feeToken = address(usdc);
        sw.fee = fee;
        sw.feeRecipient = sponsor;
        sig = _sign(pk, sw);
    }

    function test_pinIsTheDefaultBuildOfTheDelegate() public view {
        assertEq(address(drainImpl).codehash, EXPECTED_RUNTIME_CODEHASH);
        assertEq(entry.DELEGATE_CODEHASH(), EXPECTED_RUNTIME_CODEHASH);
    }

    function test_sponsoredSweep_stealthPaysNoGasSponsorGetsFee() public {
        uint256 pk = _stealthPk(1);
        address s = _fundStealth(pk, 100e6, 0);
        assertEq(entry.delegateOf(s), address(drainImpl));
        (StealthSweep7702.Sweep memory sw, bytes memory sig) = _feeSweep(pk, 1e6);
        vm.prank(sponsor);
        entry.sweep(s, sw, sig);
        assertEq(usdc.balanceOf(receiver), 99e6);
        assertEq(usdc.balanceOf(sponsor), 1e6);
        assertEq(usdc.balanceOf(s), 0);
        assertEq(s.balance, 0);
    }

    function test_noDesignatorReverts() public {
        uint256 pk = _stealthPk(2);
        address s = vm.addr(pk);
        usdc.mint(s, 10e6); // funded, never delegated (a skipped authorization looks the same)
        address[] memory t = _tokens1();
        StealthSweep7702.Sweep memory sw =
            StealthSweep7702.Sweep(receiver, t, false, address(0), 0, address(0), 0, block.timestamp + 1 hours);
        bytes memory sig = hex"00"; // never checked: the entry stops before calling the stealth address
        vm.prank(sponsor);
        vm.expectRevert(abi.encodeWithSelector(PinnedSweepEntry7702.NotDelegated.selector, s));
        entry.sweep(s, sw, sig);
        assertEq(entry.delegateOf(s), address(0));
    }

    function test_changedDelegateCodeReverts() public {
        uint256 pk = _stealthPk(3);
        address s = _fundStealth(pk, 10e6, 0);
        (StealthSweep7702.Sweep memory sw, bytes memory sig) = _feeSweep(pk, 1e6);
        // Same behaviour, one metadata byte different: the address check would pass, the hash pin does not.
        bytes memory code = address(drainImpl).code;
        code[code.length - 1] = bytes1(uint8(code[code.length - 1]) ^ 0x01);
        vm.etch(address(drainImpl), code);
        vm.prank(sponsor);
        vm.expectRevert(
            abi.encodeWithSelector(PinnedSweepEntry7702.DelegateCodeHashMismatch.selector, address(drainImpl), keccak256(code))
        );
        entry.sweep(s, sw, sig);
        assertEq(usdc.balanceOf(s), 10e6);
    }

    function test_feeMustGoToSubmittingSponsor() public {
        uint256 pk = _stealthPk(4);
        address s = _fundStealth(pk, 10e6, 0);
        (StealthSweep7702.Sweep memory sw, bytes memory sig) = _feeSweep(pk, 1e6);
        address other = makeAddr("other");
        vm.prank(other);
        vm.expectRevert(abi.encodeWithSelector(PinnedSweepEntry7702.FeeNotToSponsor.selector, sponsor, other));
        entry.sweep(s, sw, sig);
    }

    function test_sweepReplayReverts() public {
        uint256 pk = _stealthPk(5);
        address s = _fundStealth(pk, 10e6, 0);
        (StealthSweep7702.Sweep memory sw, bytes memory sig) = _feeSweep(pk, 1e6);
        vm.prank(sponsor);
        entry.sweep(s, sw, sig);
        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.BadNonce.selector);
        entry.sweep(s, sw, sig);
    }
}
