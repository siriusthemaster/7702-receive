// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// Author: Sirius (@siriusthemaster)

import {Base} from "./Base.t.sol";
import {StealthSweep7702} from "../src/vendor/StealthSweep7702.sol";
import {StealthSweepCore} from "../src/StealthSweepCore.sol";
import {PrivateReceive7702} from "../src/PrivateReceive7702.sol";

/// @notice Replay protection regression tests for the 7702 receive flow. A signed sweep authorization is
/// bound to the chain id (EIP-712 domain), to the stealth account address and to a nonce that lives in the
/// EOA's own storage. Each test replays a used or foreign authorization and asserts that it fails and that
/// no funds move.
contract ReplayProtectionTest is Base {
    PrivateReceive7702 delegateImpl;
    StealthSweep7702 otherImpl;
    uint256 mainPk = 0xA11CE;
    address main;

    function setUp() public {
        _baseSetUp();
        otherImpl = new StealthSweep7702();
        delegateImpl = new PrivateReceive7702(address(drainImpl), address(registry));
        main = vm.addr(mainPk);
        vm.signAndAttachDelegation(address(delegateImpl), mainPk);
        vm.prank(main);
        PrivateReceive7702(payable(main)).setup(meta, 100, address(0));
    }

    function _one(uint256 pk) internal view returns (StealthSweepCore.SweepItem[] memory d) {
        d = new StealthSweepCore.SweepItem[](1);
        d[0] = _item(pk, main, false);
    }

    function _batch(StealthSweepCore.SweepItem[] memory d) internal {
        vm.prank(sponsor);
        PrivateReceive7702(payable(main)).batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(0), 0));
    }

    /// Same authorization, same chain, submitted twice (direct sweep and batch entry points).
    function test_replaySameChainFails() public {
        uint256 pk = _stealthPk(100);
        address s = _fundStealth(pk, 100e6, 0);
        StealthSweepCore.SweepItem[] memory d = _one(pk);

        _batch(d);
        assertEq(usdc.balanceOf(main), 100e6);
        assertEq(StealthSweep7702(payable(s)).sweepNonce(), 1);

        // top up so a successful replay would visibly move funds
        usdc.mint(s, 5e6);

        vm.expectRevert(StealthSweep7702.BadNonce.selector);
        _batch(d);

        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.BadNonce.selector);
        StealthSweep7702(payable(s)).sweep(d[0].sweep, d[0].sig);

        assertEq(usdc.balanceOf(s), 5e6);
        assertEq(usdc.balanceOf(main), 100e6);
        assertEq(StealthSweep7702(payable(s)).sweepNonce(), 1);
    }

    /// Authorization signed for chain A is presented on chain B (fresh account, nonce still 0).
    function test_replayOtherChainIdFails() public {
        uint256 pk = _stealthPk(101);
        address s = _fundStealth(pk, 100e6, 0);
        StealthSweepCore.SweepItem[] memory d = _one(pk); // signed under the default test chain id
        uint256 chainA = block.chainid;
        uint256 chainB = chainA + 1;
        bytes32 digestA = StealthSweep7702(payable(s)).sweepDigest(d[0].sweep);
        vm.chainId(chainB);

        // the digest differs per chain, so the signature recovers a different address
        assertTrue(StealthSweep7702(payable(s)).sweepDigest(d[0].sweep) != digestA);

        vm.expectRevert(StealthSweep7702.BadSignature.selector);
        _batch(d);
        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.BadSignature.selector);
        StealthSweep7702(payable(s)).sweep(d[0].sweep, d[0].sig);

        assertEq(usdc.balanceOf(s), 100e6);
        assertEq(usdc.balanceOf(main), 0);
        assertEq(StealthSweep7702(payable(s)).sweepNonce(), 0);

        // control: the original chain still accepts it
        vm.chainId(chainA);
        _batch(d);
        assertEq(usdc.balanceOf(main), 100e6);
    }

    /// Authorization used once, then the account redelegates to another implementation and back.
    /// The nonce lives in the EOA storage, so it survives redelegation and the old signature stays dead.
    function test_replayAfterRedelegationFails() public {
        uint256 pk = _stealthPk(102);
        address s = _fundStealth(pk, 100e6, 0);
        StealthSweepCore.SweepItem[] memory d = _one(pk);
        _batch(d);
        assertEq(usdc.balanceOf(main), 100e6);

        // redelegate to a different implementation address
        vm.signAndAttachDelegation(address(otherImpl), pk);
        assertEq(StealthSweep7702(payable(s)).sweepNonce(), 1);
        usdc.mint(s, 7e6);
        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.BadNonce.selector);
        StealthSweep7702(payable(s)).sweep(d[0].sweep, d[0].sig);

        // and back to the original implementation
        vm.signAndAttachDelegation(address(drainImpl), pk);
        assertEq(StealthSweep7702(payable(s)).sweepNonce(), 1);
        vm.expectRevert(StealthSweep7702.BadNonce.selector);
        _batch(d);

        assertEq(usdc.balanceOf(s), 7e6);
        assertEq(usdc.balanceOf(main), 100e6);
    }

    /// An authorization signed by one stealth key must not work on another stealth account: the domain
    /// binds the account address.
    function test_replayOnOtherAccountFails() public {
        uint256 pk = _stealthPk(103);
        uint256 pk2 = _stealthPk(104);
        _fundStealth(pk, 10e6, 0);
        address s2 = _fundStealth(pk2, 10e6, 0);
        StealthSweepCore.SweepItem[] memory d = _one(pk);
        d[0].stealth = s2; // swap the target account, keep the first account's signature
        vm.expectRevert(StealthSweep7702.BadSignature.selector);
        _batch(d);
        assertEq(usdc.balanceOf(s2), 10e6);
    }
}
