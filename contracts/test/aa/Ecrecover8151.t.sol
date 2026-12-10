// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "../Base.t.sol";
import {StealthSweepAccount} from "../../src/aa/StealthSweepAccount.sol";
import {StealthSweep7702} from "../../src/vendor/StealthSweep7702.sol";
import {EntryPoint} from "account-abstraction/core/EntryPoint.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";

/// EIP-8151 harness: ecrecover returns empty output (address(0)) for this account, exactly what the EIP
/// defines for a 0xef0101 account that retired its ECDSA key (EIP-7851) and does not vouch.
contract StealthSweepAccount8151 is StealthSweepAccount {
    constructor(address ep) StealthSweepAccount(ep) {}

    function _ecrecover(bytes32, uint8, bytes32, bytes32) internal pure override returns (address) {
        return address(0);
    }
}

contract StealthSweep7702_8151 is StealthSweep7702 {
    function _ecrecover(bytes32, uint8, bytes32, bytes32) internal pure override returns (address) {
        return address(0);
    }
}

/// Fork-semantics tests for EIP-8151: what happens to a one-time stealth account whose only sweep
/// authorization is its own key's ecrecover once ecrecover stops vouching, and the recovery fallback.
contract Ecrecover8151Test is Base {
    EntryPoint ep;
    StealthSweepAccount acct;
    StealthSweepAccount8151 acct8151;
    StealthSweep7702_8151 drain8151;
    address bundler = makeAddr("bundler");
    address dest = makeAddr("fresh-destination");
    address rescuer = makeAddr("recovery");
    bytes20 constant MARKER = bytes20(bytes2(0x7702));
    uint256 constant N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;

    function setUp() public {
        _baseSetUp();
        ep = new EntryPoint();
        acct = new StealthSweepAccount(address(ep));
        acct8151 = new StealthSweepAccount8151(address(ep));
        drain8151 = new StealthSweep7702_8151();
    }

    // ------------------------------------------------------------------ helpers (4337 account)

    function _stealth(uint256 pk, address impl, uint256 usdcAmt, uint256 ethAmt) internal returns (address s) {
        s = vm.addr(pk);
        usdc.mint(s, usdcAmt);
        vm.deal(s, ethAmt);
        vm.signAndAttachDelegation(impl, pk);
    }

    function _exitNoReserve(address to) internal view returns (StealthSweepAccount.Exit memory e) {
        e.to = to;
        e.tokens = _tokens1();
    }

    /// Self-funded (prefund) UserOp, no paymaster, signed by the one-time key.
    function _op(uint256 pk, bytes memory callData) internal view returns (PackedUserOperation memory op) {
        op.sender = vm.addr(pk);
        op.nonce = ep.getNonce(op.sender, 0);
        op.initCode = abi.encodePacked(MARKER);
        op.callData = callData;
        op.accountGasLimits = bytes32(uint256(300_000) << 128 | uint256(300_000));
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32(uint256(1 gwei) << 128 | uint256(2 gwei));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, ep.getUserOpHash(op));
        op.signature = abi.encodePacked(r, s, v);
    }

    function _handle(PackedUserOperation memory op) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(bundler, bundler);
        ep.handleOps(ops, payable(bundler));
    }

    /// The own-key UserOp is dead: validateUserOp returns SIG_VALIDATION_FAILED (1) for a correctly signed
    /// op, and handleOps refuses it (self-funded mode: the account returns before paying the prefund, AA21).
    function _expectDeadUserOp(PackedUserOperation memory op) internal {
        bytes32 h = ep.getUserOpHash(op);
        vm.prank(address(ep));
        assertEq(StealthSweepAccount(payable(op.sender)).validateUserOp(op, h, 0), 1);
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(bundler, bundler);
        vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, "AA21 didn't pay prefund"));
        ep.handleOps(ops, payable(bundler));
    }

    // ------------------------------------------------------------------ lockout (the EIP-7851 text)

    /// Documents the lockout: with ecrecover returning empty output and no fallback, the old ECDSA-only
    /// paths cannot move the funds at all. 4337: the UserOp never validates (SIG_VALIDATION_FAILED). 7702: a correctly
    /// signed Sweep reverts BadSignature. Funds stay in the stealth address.
    function test_lockout_without_fallback_documented() public {
        uint256 pk = _stealthPk(81);
        address s = _stealth(pk, address(acct8151), 100e6, 0.01 ether);
        _expectDeadUserOp(_op(pk, abi.encodeCall(StealthSweepAccount.exit, (_exitNoReserve(dest)))));
        assertEq(StealthSweepAccount(payable(s)).recovery(), address(0));
        vm.prank(rescuer);
        vm.expectRevert(StealthSweepAccount.NotRecovery.selector);
        StealthSweepAccount(payable(s)).recoveryExit(_exitNoReserve(dest));
        assertEq(usdc.balanceOf(s), 100e6);
        assertEq(usdc.balanceOf(dest), 0);

        uint256 pk2 = _stealthPk(82);
        address s2 = _stealth(pk2, address(drain8151), 50e6, 0);
        StealthSweep7702.Sweep memory sw = _sweep(s2, dest, _tokens1(), false, block.timestamp + 1 hours);
        bytes memory sig = _sign(pk2, sw);
        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.BadSignature.selector);
        StealthSweep7702(payable(s2)).sweep(sw, sig);
        assertEq(usdc.balanceOf(s2), 50e6);
    }

    // ------------------------------------------------------------------ recovery path (4337 account)

    /// Recovery is named by an own-key UserOp while ECDSA works; after the fork (harness) the UserOp path is
    /// dead but `recovery` sweeps directly and the funds reach e.to.
    function test_recoveryPath_sweepsAfter8151_account() public {
        uint256 pk = _stealthPk(83);
        address s = _stealth(pk, address(acct), 100e6, 0.01 ether);
        _handle(_op(pk, abi.encodeCall(StealthSweepAccount.setRecovery, (rescuer))));
        assertEq(StealthSweepAccount(payable(s)).recovery(), rescuer);

        vm.signAndAttachDelegation(address(acct8151), pk); // ECDSA retired: ecrecover goes dark
        assertEq(StealthSweepAccount(payable(s)).recovery(), rescuer); // namespaced slot survives
        _expectDeadUserOp(_op(pk, abi.encodeCall(StealthSweepAccount.exit, (_exitNoReserve(dest)))));

        StealthSweepAccount.Exit memory e = _exitNoReserve(dest);
        e.sweepEth = true;
        uint256 ethBefore = s.balance;
        vm.prank(rescuer);
        StealthSweepAccount(payable(s)).recoveryExit(e);
        assertEq(usdc.balanceOf(dest), 100e6);
        assertEq(usdc.balanceOf(s), 0);
        assertEq(dest.balance, ethBefore);
        assertEq(s.balance, 0);
    }

    function test_recoveryPath_onlyRecovery_account() public {
        uint256 pk = _stealthPk(84);
        address s = _stealth(pk, address(acct8151), 10e6, 0);
        vm.prank(s); // a tx the key holder sends to its own address
        StealthSweepAccount(payable(s)).setRecovery(rescuer);
        vm.prank(sponsor);
        vm.expectRevert(StealthSweepAccount.NotRecovery.selector);
        StealthSweepAccount(payable(s)).recoveryExit(_exitNoReserve(sponsor));
        vm.prank(rescuer);
        vm.expectRevert(StealthSweepAccount.NotEntryPoint.selector);
        StealthSweepAccount(payable(s)).setRecovery(sponsor);
        // recovery path reverts (not swallowed) when the sweep fails
        StealthSweepAccount.Exit memory e = _exitNoReserve(dest);
        e.sink = address(0xdead);
        vm.prank(rescuer);
        vm.expectRevert();
        StealthSweepAccount(payable(s)).recoveryExit(e);
        assertEq(usdc.balanceOf(s), 10e6);
    }

    // ------------------------------------------------------------------ normal path unchanged (4337)

    function test_normalPath_stillSweeps_account() public {
        uint256 pk = _stealthPk(85);
        address s = _stealth(pk, address(acct), 100e6, 0.01 ether);
        _handle(_op(pk, abi.encodeCall(StealthSweepAccount.exit, (_exitNoReserve(dest)))));
        assertEq(usdc.balanceOf(dest), 100e6);
        assertEq(usdc.balanceOf(s), 0);
    }

    function test_highS_and_v_handling_unchanged_account() public {
        uint256 pk = _stealthPk(86);
        address s = _stealth(pk, address(acct), 0, 0);
        bytes32 h = keccak256("userOpHash");
        (uint8 v, bytes32 r, bytes32 ss) = vm.sign(pk, h);
        PackedUserOperation memory op;
        op.sender = s;
        vm.startPrank(address(ep));
        op.signature = abi.encodePacked(r, ss, v);
        assertEq(StealthSweepAccount(payable(s)).validateUserOp(op, h, 0), 0, "low-s v=27/28");
        op.signature = abi.encodePacked(r, ss, v - 27);
        assertEq(StealthSweepAccount(payable(s)).validateUserOp(op, h, 0), 0, "v=0/1 is lifted by 27");
        op.signature = abi.encodePacked(r, bytes32(N - uint256(ss)), v == 27 ? uint8(28) : uint8(27));
        assertEq(StealthSweepAccount(payable(s)).validateUserOp(op, h, 0), 1, "high-s refused");
        op.signature = abi.encodePacked(r, ss);
        assertEq(StealthSweepAccount(payable(s)).validateUserOp(op, h, 0), 1, "bad length refused");
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ StealthSweep7702

    function _setRecoverySig(uint256 pk, address account, address r, uint256 nonce, uint256 dl)
        internal
        view
        returns (bytes memory)
    {
        bytes32 d = StealthSweep7702(payable(account)).setRecoveryDigest(r, nonce, dl);
        (uint8 v, bytes32 rr, bytes32 ss) = vm.sign(pk, d);
        return abi.encodePacked(rr, ss, v);
    }

    function test_recoveryPath_sweepsAfter8151_7702() public {
        uint256 pk = _stealthPk(87);
        address s = _fundStealth(pk, 40e6, 1 ether);
        StealthSweep7702 a = StealthSweep7702(payable(s));
        uint256 dl = block.timestamp + 1 hours;
        bytes memory sig = _setRecoverySig(pk, s, rescuer, 0, dl);
        vm.prank(sponsor); // any sponsor submits, key signed
        a.setRecovery(rescuer, 0, dl, sig);
        assertEq(a.recovery(), rescuer);
        assertEq(a.sweepNonce(), 1);
        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.BadNonce.selector);
        a.setRecovery(sponsor, 0, dl, sig); // no replay

        vm.signAndAttachDelegation(address(drain8151), pk); // ECDSA retired
        StealthSweep7702.Sweep memory sw = _sweep(s, dest, _tokens1(), true, dl);
        bytes memory swSig = _sign(pk, sw);
        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.BadSignature.selector);
        a.sweep(sw, swSig); // signed path is dead

        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.BadSignature.selector);
        a.sweep(sw, ""); // nobody else gets the unsigned path

        vm.prank(rescuer);
        a.sweep(sw, "");
        assertEq(usdc.balanceOf(dest), 40e6);
        assertEq(dest.balance, 1 ether);
        assertEq(a.sweepNonce(), 2);
    }

    function test_setRecovery_badSigRefused_7702() public {
        uint256 pk = _stealthPk(88);
        address s = _fundStealth(pk, 1e6, 0);
        uint256 dl = block.timestamp + 1 hours;
        bytes memory wrong = _setRecoverySig(_stealthPk(89), s, sponsor, 0, dl);
        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.BadSignature.selector);
        StealthSweep7702(payable(s)).setRecovery(sponsor, 0, dl, wrong);
        vm.warp(dl + 1);
        bytes memory late = _setRecoverySig(pk, s, sponsor, 0, dl);
        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.Expired.selector);
        StealthSweep7702(payable(s)).setRecovery(sponsor, 0, dl, late);
        vm.prank(s); // self-call needs no signature
        StealthSweep7702(payable(s)).setRecovery(rescuer, 0, block.timestamp, "");
        assertEq(StealthSweep7702(payable(s)).recovery(), rescuer);
    }

    function test_normalPath_stillSweeps_7702() public {
        uint256 pk = _stealthPk(90);
        address s = _fundStealth(pk, 25e6, 0);
        StealthSweep7702.Sweep memory sw = _sweep(s, dest, _tokens1(), false, block.timestamp + 1 hours);
        bytes memory sig = _sign(pk, sw);
        vm.prank(sponsor);
        StealthSweep7702(payable(s)).sweep(sw, sig);
        assertEq(usdc.balanceOf(dest), 25e6);
    }

    function test_highS_and_v_handling_unchanged_7702() public {
        uint256 pk = _stealthPk(91);
        address s = _fundStealth(pk, 25e6, 0);
        StealthSweep7702 a = StealthSweep7702(payable(s));
        StealthSweep7702.Sweep memory sw = _sweep(s, dest, _tokens1(), false, block.timestamp + 1 hours);
        (uint8 v, bytes32 r, bytes32 ss) = vm.sign(pk, a.sweepDigest(sw));
        bytes memory highS = abi.encodePacked(r, bytes32(N - uint256(ss)), v == 27 ? uint8(28) : uint8(27));
        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.BadSignature.selector);
        a.sweep(sw, highS);
        vm.prank(sponsor);
        a.sweep(sw, abi.encodePacked(r, ss, v - 27)); // v = 0/1 accepted as before
        assertEq(usdc.balanceOf(dest), 25e6);
    }
}
