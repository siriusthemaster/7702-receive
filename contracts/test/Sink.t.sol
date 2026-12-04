// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "./Base.t.sol";
import {StealthSweep7702} from "../src/vendor/StealthSweep7702.sol";
import {StealthSweepCore} from "../src/StealthSweepCore.sol";
import {StealthSinkBatcher} from "../src/StealthSinkBatcher.sol";
import {ShieldedPoolSink, IShieldedPool, PoolDepositForwarder} from "../src/sinks/ShieldedPoolSink.sol";
import {MockShieldedPool} from "./mocks/MockShieldedPool.sol";

contract SinkTest is Base {
    StealthSinkBatcher batcher;
    MockShieldedPool pool;
    ShieldedPoolSink sink;
    address user = makeAddr("user-main-account");

    function setUp() public {
        _baseSetUp();
        batcher = new StealthSinkBatcher(address(drainImpl));
        pool = new MockShieldedPool();
        sink = new ShieldedPoolSink(IShieldedPool(address(pool)));
    }

    function _paid(uint256 pk, address to, uint256 amt, uint256 fee) internal returns (StealthSweepCore.SweepItem memory it) {
        address s = _fundStealth(pk, amt, 0);
        StealthSweep7702.Sweep memory sw = _sweep(s, to, _tokens1(), false, block.timestamp + 1 hours);
        if (fee != 0) {
            sw.feeToken = address(usdc);
            sw.fee = fee;
            sw.feeRecipient = sponsor;
        }
        it = StealthSweepCore.SweepItem(s, sw, _sign(pk, sw));
    }

    function test_sweepIntoPoolOneCommitmentPerPayment() public {
        bytes32[] memory secrets = new bytes32[](3);
        bytes32[] memory commits = new bytes32[](3);
        StealthSweepCore.SweepItem[] memory items = new StealthSweepCore.SweepItem[](3);
        for (uint256 i; i < 3; ++i) {
            secrets[i] = keccak256(abi.encode("note", i));
            commits[i] = keccak256(abi.encode(secrets[i]));
            items[i] = _paid(_stealthPk(900 + i), sink.sinkAddress(commits[i]), 10e6 * (i + 1), 0.1e6);
        }
        vm.prank(sponsor);
        batcher.sweepToSink(items, sink, commits, _tokens1());
        for (uint256 i; i < 3; ++i) {
            assertEq(pool.notes(commits[i], address(usdc)), 10e6 * (i + 1) - 0.1e6);
            assertEq(usdc.balanceOf(sink.sinkAddress(commits[i])), 0);
        }
        assertEq(usdc.balanceOf(sponsor), 0.3e6);
        // later, unrelated tx: withdraw a note to the user's account
        pool.withdraw(secrets[1], address(usdc), user);
        assertEq(usdc.balanceOf(user), 19.9e6);
    }

    function test_sinkMismatchReverts() public {
        bytes32 c = keccak256("c");
        StealthSweepCore.SweepItem[] memory items = new StealthSweepCore.SweepItem[](1);
        items[0] = _paid(_stealthPk(950), user, 1e6, 0); // signed for user, not the sink
        bytes32[] memory cs = new bytes32[](1);
        cs[0] = c;
        vm.expectRevert(abi.encodeWithSelector(StealthSinkBatcher.SinkMismatch.selector, 0));
        batcher.sweepToSink(items, sink, cs, _tokens1());
    }

    function test_sponsorCannotSwapCommitment() public {
        bytes32 mine = keccak256("mine");
        bytes32 theirs = keccak256("theirs");
        StealthSweepCore.SweepItem[] memory items = new StealthSweepCore.SweepItem[](1);
        items[0] = _paid(_stealthPk(951), sink.sinkAddress(mine), 1e6, 0);
        bytes32[] memory cs = new bytes32[](1);
        cs[0] = theirs;
        vm.expectRevert(abi.encodeWithSelector(StealthSinkBatcher.SinkMismatch.selector, 0));
        batcher.sweepToSink(items, sink, cs, _tokens1());
        // Changing `to` instead breaks the one-time signature.
        items[0].sweep.to = sink.sinkAddress(theirs);
        cs[0] = theirs;
        vm.expectRevert(StealthSweep7702.BadSignature.selector);
        batcher.sweepToSink(items, sink, cs, _tokens1());
    }

    function test_forwarderOnlyDepositsToItsCommitment() public {
        bytes32 c = keccak256("x");
        address f = sink.sinkAddress(c);
        usdc.mint(f, 5e6);
        address[] memory t = _tokens1();
        sink.settle(c, t);
        assertEq(pool.notes(c, address(usdc)), 5e6);
        vm.expectRevert(PoolDepositForwarder.OnlySink.selector);
        PoolDepositForwarder(payable(f)).flush(address(usdc));
    }

    function test_ethIntoPool() public {
        bytes32 c = keccak256("eth-note");
        uint256 pk = _stealthPk(960);
        address s = _fundStealth(pk, 0, 0.5 ether);
        StealthSweep7702.Sweep memory sw = _sweep(s, sink.sinkAddress(c), new address[](0), true, block.timestamp + 1 hours);
        sw.fee = 0.001 ether;
        sw.feeRecipient = sponsor;
        StealthSweepCore.SweepItem[] memory items = new StealthSweepCore.SweepItem[](1);
        items[0] = StealthSweepCore.SweepItem(s, sw, _sign(pk, sw));
        bytes32[] memory cs = new bytes32[](1);
        cs[0] = c;
        address[] memory t = new address[](1); // address(0) = ETH
        batcher.sweepToSink(items, sink, cs, t);
        assertEq(pool.notes(c, address(0)), 0.499 ether);
    }

    function test_sweepManyToFreshAddresses() public {
        StealthSweepCore.SweepItem[] memory items = new StealthSweepCore.SweepItem[](2);
        address f1 = makeAddr("fresh1");
        address f2 = makeAddr("fresh2");
        items[0] = _paid(_stealthPk(970), f1, 3e6, 0);
        items[1] = _paid(_stealthPk(971), f2, 4e6, 0);
        batcher.sweepMany(items);
        assertEq(usdc.balanceOf(f1), 3e6);
        assertEq(usdc.balanceOf(f2), 4e6);
    }

    function test_batcherRefusesImplicitFeeRecipient() public {
        uint256 pk = _stealthPk(980);
        address s = _fundStealth(pk, 3e6, 0);
        StealthSweep7702.Sweep memory sw = _sweep(s, user, _tokens1(), false, block.timestamp + 1 hours);
        sw.feeToken = address(usdc);
        sw.fee = 1e6; // feeRecipient 0 would pay the batcher contract
        StealthSweepCore.SweepItem[] memory items = new StealthSweepCore.SweepItem[](1);
        items[0] = StealthSweepCore.SweepItem(s, sw, _sign(pk, sw));
        vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.FeeRecipientRequired.selector, s));
        batcher.sweepMany(items);
    }
}
