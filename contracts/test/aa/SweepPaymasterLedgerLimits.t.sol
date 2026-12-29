// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "../Base.t.sol";
import {StealthSweepAccount} from "../../src/aa/StealthSweepAccount.sol";
import {SweepPaymaster} from "../../src/aa/SweepPaymaster.sol";
import {EntryPoint} from "account-abstraction/core/EntryPoint.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";

/// Tests for the uint96 range of SweepPaymaster fees and maximum operation costs.
/// Real EntryPoint v0.8, local only.
/// @author Sirius (@siriusthemaster)
contract SweepPaymasterLedgerLimitsTest is Base {
    EntryPoint ep;
    StealthSweepAccount acct;
    SweepPaymaster pm;
    address bundler = makeAddr("bundler");
    address dest = makeAddr("fresh-destination");
    uint256 constant MAX96 = type(uint96).max;

    function setUp() public {
        _baseSetUp();
        ep = new EntryPoint();
        acct = new StealthSweepAccount(address(ep));
        pm = new SweepPaymaster(IEntryPoint(address(ep)), _cfg(0.05 ether));
        pm.deposit{value: 1 ether}();
    }

    function _cfg(uint256 maxCostPerOp) internal view returns (SweepPaymaster.Config memory) {
        return SweepPaymaster.Config({
            module: address(0),
            sweepSelector: bytes4(0),
            accountImpl: address(acct),
            feeToken: address(usdc),
            minFee: 0.1e6,
            feePerEth: 50e6,
            maxCostPerOp: maxCostPerOp,
            maxTokens: 4,
            maxStrikes: 2,
            signer: address(0)
        });
    }

    function _op(uint256 pk, uint256 fee) internal view returns (PackedUserOperation memory op) {
        StealthSweepAccount.Exit memory e;
        e.to = dest;
        e.tokens = _tokens1();
        e.reserveToken = address(usdc);
        e.reserveFor = address(pm);
        e.reserveAmount = fee;
        op.sender = vm.addr(pk);
        op.nonce = ep.getNonce(op.sender, 0);
        op.initCode = abi.encodePacked(bytes20(bytes2(0x7702)));
        op.callData = abi.encodeCall(StealthSweepAccount.exit, (e));
        op.accountGasLimits = bytes32(uint256(300_000) << 128 | uint256(300_000));
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32(uint256(1 gwei) << 128 | uint256(2 gwei));
        op.paymasterAndData =
            abi.encodePacked(address(pm), uint128(200_000), uint128(120_000), address(usdc), fee, uint48(0), uint48(0));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, ep.getUserOpHash(op));
        op.signature = abi.encodePacked(r, s, v);
    }

    function _ops(PackedUserOperation memory op) internal pure returns (PackedUserOperation[] memory ops) {
        ops = new PackedUserOperation[](1);
        ops[0] = op;
    }

    function _stealth(uint256 pk, uint256 amt) internal returns (address s) {
        s = vm.addr(pk);
        usdc.mint(s, amt);
        vm.signAndAttachDelegation(address(acct), pk);
    }

    function test_validationRequiresFeeWithinUint96() public {
        uint256 pk = _stealthPk(950);
        uint256 fee = MAX96 + 1;
        _stealth(pk, fee + 100e6);
        PackedUserOperation[] memory ops = _ops(_op(pk, fee)); // build first: _op makes external calls
        vm.prank(bundler, bundler);
        vm.expectRevert(
            abi.encodeWithSelector(
                IEntryPoint.FailedOpWithRevert.selector,
                0,
                "AA33 reverted",
                abi.encodeWithSelector(SweepPaymaster.ExceedsLedger.selector, fee)
            )
        );
        ep.handleOps(ops, payable(bundler));
    }

    /// Boundary: the maximum fee is accepted, recorded exactly and fully withdrawable.
    function test_maximumUint96FeeIsRecordedAndWithdrawable() public {
        uint256 pk = _stealthPk(951);
        _stealth(pk, MAX96 + 100e6);
        PackedUserOperation[] memory ops = _ops(_op(pk, MAX96));
        vm.prank(bundler, bundler);
        ep.handleOps(ops, payable(bundler));
        (, uint96 collected,,) = pm.totals();
        assertEq(collected, MAX96);
        assertEq(usdc.balanceOf(address(pm)), MAX96);
        address treasury = makeAddr("treasury");
        pm.withdrawFees(treasury, MAX96);
        assertEq(usdc.balanceOf(treasury), MAX96);
        assertEq(usdc.balanceOf(address(pm)), 0, "all fees withdrawn");
    }

    function test_constructorRequiresMaxCostWithinUint96() public {
        vm.expectRevert(abi.encodeWithSelector(SweepPaymaster.ExceedsLedger.selector, MAX96 + 1));
        new SweepPaymaster(IEntryPoint(address(ep)), _cfg(MAX96 + 1));
    }
}
