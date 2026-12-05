// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "../Base.t.sol";
import {Vm} from "forge-std/Vm.sol";
import {StealthSweepAccount} from "../../src/aa/StealthSweepAccount.sol";
import {SweepPaymaster} from "../../src/aa/SweepPaymaster.sol";
import {EntryPoint} from "account-abstraction/core/EntryPoint.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";

contract RejectEth {
    receive() external payable {
        revert("no");
    }
}

/// Pretends to be a stealth account: validates anything, exits nothing. The paymaster must refuse it.
contract EvilAccount {
    function validateUserOp(PackedUserOperation calldata, bytes32, uint256) external pure returns (uint256) {
        return 0;
    }

    function exit(StealthSweepAccount.Exit calldata) external {}
}

/// One-time stealth EOA as an ERC-4337 v0.8 account via EIP-7702 (StealthSweepAccount), sponsored by the
/// hardened SweepPaymaster. Real EntryPoint v0.8, direct handleOps from a bundler EOA.
contract StealthAccount4337Test is Base {
    EntryPoint ep;
    StealthSweepAccount acct;
    SweepPaymaster pm;
    address bundler = makeAddr("bundler");
    address dest = makeAddr("fresh-destination");
    uint256 signerPk = 0x5167E2;
    bytes20 constant MARKER = bytes20(bytes2(0x7702));

    uint128 pmPostOp = 120_000;
    uint256 maxFee = 2 gwei;
    uint48 validUntil;
    uint48 validAfter;

    function setUp() public {
        _baseSetUp();
        ep = new EntryPoint();
        acct = new StealthSweepAccount(address(ep));
        pm = _newPm(address(0));
    }

    function _newPm(address signer) internal returns (SweepPaymaster p) {
        p = new SweepPaymaster(
            IEntryPoint(address(ep)),
            SweepPaymaster.Config({
                module: address(0),
                sweepSelector: bytes4(0),
                accountImpl: address(acct),
                feeToken: address(usdc),
                minFee: 0.1e6,
                feePerEth: 50e6,
                maxCostPerOp: 0.05 ether,
                maxTokens: 4,
                maxStrikes: 2,
                signer: signer
            })
        );
        p.deposit{value: 1 ether}();
    }

    function _stealth(uint256 pk, uint256 usdcAmt, uint256 ethAmt) internal returns (address s) {
        s = vm.addr(pk);
        usdc.mint(s, usdcAmt);
        vm.deal(s, ethAmt);
        vm.signAndAttachDelegation(address(acct), pk);
    }

    function _exit(address to) internal view returns (StealthSweepAccount.Exit memory e) {
        e.to = to;
        e.tokens = _tokens1();
        e.reserveToken = address(usdc);
        e.reserveFor = address(pm);
    }

    function _op(uint256 pk, StealthSweepAccount.Exit memory e, SweepPaymaster p, uint256 fee, address feeToken)
        internal
        view
        returns (PackedUserOperation memory op)
    {
        // the signed Exit reserves exactly the quoted fee unless a test set reserveAmount itself
        if (address(p) != address(0) && e.reserveToken != address(0) && e.reserveAmount == 0) e.reserveAmount = fee;
        op.sender = vm.addr(pk);
        op.nonce = ep.getNonce(op.sender, 0);
        op.initCode = abi.encodePacked(MARKER);
        op.callData = abi.encodeCall(StealthSweepAccount.exit, (e));
        op.accountGasLimits = bytes32(uint256(300_000) << 128 | uint256(300_000));
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32(uint256(1 gwei) << 128 | maxFee);
        if (address(p) != address(0)) {
            op.paymasterAndData =
                abi.encodePacked(address(p), uint128(200_000), pmPostOp, feeToken, fee, validUntil, validAfter);
            if (p.SIGNER() != address(0)) {
                bytes32 h = p.getHash(op, feeToken, fee, validUntil, validAfter);
                (uint8 v, bytes32 r, bytes32 s) =
                    vm.sign(signerPk, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", h)));
                op.paymasterAndData = abi.encodePacked(op.paymasterAndData, r, s, v);
            }
        }
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(pk, ep.getUserOpHash(op));
        op.signature = abi.encodePacked(r2, s2, v2);
    }

    function _handle(PackedUserOperation memory op) internal returns (uint256 gasUsed) {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(bundler, bundler);
        uint256 g = gasleft();
        ep.handleOps(ops, payable(bundler));
        gasUsed = g - gasleft();
    }

    function _expectFail(PackedUserOperation memory op, bytes memory err) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(bundler, bundler);
        vm.expectRevert(err);
        ep.handleOps(ops, payable(bundler));
    }

    function _pmRevert(bytes memory inner) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IEntryPoint.FailedOpWithRevert.selector, 0, "AA33 reverted", inner);
    }

    // ------------------------------------------------------------------ happy paths

    function test_tokenOnlyStealthExitsViaPaymaster() public {
        uint256 pk = _stealthPk(1);
        address s = _stealth(pk, 100e6, 0);
        uint256 dep0 = ep.balanceOf(address(pm));
        uint256 g = _handle(_op(pk, _exit(dest), pm, 0.5e6, address(usdc)));
        emit log_named_uint("handleOps gas, 1 token-only stealth exit via paymaster", g);

        assertEq(usdc.balanceOf(dest), 99.5e6, "destination got everything minus fee");
        assertEq(usdc.balanceOf(address(pm)), 0.5e6, "fee pulled in postOp");
        assertEq(usdc.balanceOf(s), 0);
        assertEq(s.balance, 0, "stealth never held ETH");
        assertEq(usdc.allowance(s, address(pm)), 0, "allowance consumed");
        assertLt(ep.balanceOf(address(pm)), dep0, "paymaster deposit paid gas");
        (uint96 sponsored, uint96 collected, uint32 ops, uint32 failed) = pm.totals();
        (uint128 bad,) = pm.ledger();
        assertEq(ops, 1);
        assertEq(failed, 0);
        assertEq(bad, 0);
        assertEq(collected, 0.5e6);
        uint256 drop = dep0 - ep.balanceOf(address(pm));
        assertLe(sponsored, drop, "booked cost is the pre-postOp cost");
        assertLe(drop - sponsored, uint256(pmPostOp) * 1 gwei + 2e13, "gap is at most postOp gas + penalty");
        emit log_named_uint("deposit drop (wei) per sweep at 1 gwei effective", drop);
    }

    function test_ethOnlyStealthPaysItsOwnGasNoPaymaster() public {
        uint256 pk = _stealthPk(2);
        address s = _stealth(pk, 0, 0.01 ether);
        StealthSweepAccount.Exit memory e;
        e.to = dest;
        e.sweepEth = true;
        PackedUserOperation memory op = _op(pk, e, SweepPaymaster(address(0)), 0, address(0));
        _handle(op);
        uint256 maxCost = (300_000 + 300_000 + 60_000) * maxFee;
        assertGe(dest.balance, 0.01 ether - maxCost, "dest got the ETH minus the prefund");
        assertLe(s.balance, maxCost, "only the unused prefund refund is left");
    }

    function test_feePulledEvenWhenSweepFails() public {
        uint256 pk = _stealthPk(3);
        address s = _stealth(pk, 100e6, 1);
        StealthSweepAccount.Exit memory e = _exit(address(new RejectEth()));
        e.sweepEth = true; // ETH to a contract that reverts => the sweep self-call reverts
        vm.recordLogs();
        _handle(_op(pk, e, pm, 0.5e6, address(usdc)));
        assertTrue(_sawExitFailed(), "ExitFailed emitted");
        assertEq(usdc.balanceOf(address(pm)), 0.5e6, "paymaster still paid");
        assertEq(usdc.balanceOf(s), 99.5e6, "rest untouched (sweep rolled back)");
        assertEq(s.balance, 1, "ETH untouched");
        assertEq(pm.strikes(s), 0, "paid op is not a strike");
        (, uint96 collected,, uint32 failed) = pm.totals();
        (uint128 bad,) = pm.ledger();
        assertEq(bad, 0, "no bad debt");
        assertEq(failed, 0);
        assertEq(collected, 0.5e6);
    }

    function _sawExitFailed() internal returns (bool) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == StealthSweepAccount.ExitFailed.selector) return true;
        }
        return false;
    }

    // ------------------------------------------------------------------ ERC-7562 shape of validation

    /// Validation must not write the token allowance (keccak(pm . keccak(sender . slot)) is not
    /// sender-associated under ERC-7562); it may only touch the account itself and the EntryPoint deposit.
    function test_validationWritesNoTokenStorage() public {
        uint256 pk = _stealthPk(21);
        address s = _stealth(pk, 100e6, 0);
        PackedUserOperation memory op = _op(pk, _exit(dest), pm, 0.5e6, address(usdc));
        bytes32 h = ep.getUserOpHash(op);
        vm.record();
        vm.prank(address(ep));
        uint256 vd = StealthSweepAccount(payable(s)).validateUserOp(op, h, 0);
        (, bytes32[] memory writes) = vm.accesses(address(usdc));
        assertEq(vd, 0, "signature ok");
        assertEq(writes.length, 0, "no token storage written in validation");
        assertEq(usdc.allowance(s, address(pm)), 0, "no allowance before execution");
    }

    function test_approvalHappensInExecution() public {
        uint256 pk = _stealthPk(22);
        address s = _stealth(pk, 100e6, 0);
        StealthSweepAccount.Exit memory e = _exit(dest);
        e.reserveAmount = 0.7e6; // reserve more than the fee: the surplus stays approved, not swept
        _handle(_op(pk, e, pm, 0.5e6, address(usdc)));
        assertEq(usdc.balanceOf(dest), 99.3e6);
        assertEq(usdc.balanceOf(address(pm)), 0.5e6);
        assertEq(usdc.balanceOf(s), 0.2e6, "unused reserve stays with the one-time key");
        assertEq(usdc.allowance(s, address(pm)), 0.2e6);
    }

    function test_rejectsReserveBelowFee() public {
        uint256 pk = _stealthPk(23);
        _stealth(pk, 100e6, 0);
        StealthSweepAccount.Exit memory e = _exit(dest);
        e.reserveAmount = 0.5e6 - 1;
        _expectFail(_op(pk, e, pm, 0.5e6, address(usdc)), _pmRevert(abi.encodeWithSelector(SweepPaymaster.NotASweep.selector)));
    }

    function test_rejectsCallGasBelowStealthMinimum() public {
        uint256 pk = _stealthPk(24);
        _stealth(pk, 100e6, 0);
        StealthSweepAccount.Exit memory e = _exit(dest);
        e.reserveAmount = 0.5e6;
        PackedUserOperation memory op = _op(pk, e, pm, 0.5e6, address(usdc));
        op.accountGasLimits = bytes32(uint256(300_000) << 128 | uint256(99_999));
        (uint8 v, bytes32 r, bytes32 ss) = vm.sign(pk, ep.getUserOpHash(op));
        op.signature = abi.encodePacked(r, ss, v);
        _expectFail(op, _pmRevert(abi.encodeWithSelector(SweepPaymaster.CallGasTooLow.selector)));
    }

    function test_sweepOnlyCallableBySelf() public {
        uint256 pk = _stealthPk(25);
        address s = _stealth(pk, 100e6, 0);
        vm.expectRevert(StealthSweepAccount.NotSelf.selector);
        StealthSweepAccount(payable(s)).sweep(_exit(makeAddr("thief")));
    }

    function test_replayOfSameOpRejected() public {
        uint256 pk = _stealthPk(4);
        _stealth(pk, 100e6, 0);
        PackedUserOperation memory op = _op(pk, _exit(dest), pm, 0.5e6, address(usdc));
        _handle(op);
        _expectFail(op, abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, "AA25 invalid account nonce"));
    }

    // ------------------------------------------------------------------ per-sweep limits

    function test_rejectsFeeBelowQuote() public {
        uint256 pk = _stealthPk(5);
        _stealth(pk, 100e6, 0);
        uint256 maxCost = (300_000 + 300_000 + 60_000 + 200_000 + uint256(pmPostOp)) * maxFee;
        uint256 req = pm.requiredFee(maxCost);
        _expectFail(
            _op(pk, _exit(dest), pm, req - 1, address(usdc)),
            _pmRevert(abi.encodeWithSelector(SweepPaymaster.FeeTooLow.selector, req - 1, req))
        );
    }

    function test_rejectsCostAbovePerOpCap() public {
        uint256 pk = _stealthPk(6);
        _stealth(pk, 100e6, 0);
        maxFee = 100 gwei;
        uint256 maxCost = (300_000 + 300_000 + 60_000 + 200_000 + uint256(pmPostOp)) * maxFee;
        _expectFail(
            _op(pk, _exit(dest), pm, 50e6, address(usdc)),
            _pmRevert(abi.encodeWithSelector(SweepPaymaster.CostTooHigh.selector, maxCost))
        );
    }

    function test_rejectsWrongFeeToken() public {
        uint256 pk = _stealthPk(7);
        _stealth(pk, 100e6, 0);
        _expectFail(_op(pk, _exit(dest), pm, 1e6, address(dai)), _pmRevert(abi.encodeWithSelector(SweepPaymaster.WrongFeeToken.selector)));
    }

    function test_rejectsTooManyTokens() public {
        uint256 pk = _stealthPk(8);
        _stealth(pk, 100e6, 0);
        StealthSweepAccount.Exit memory e = _exit(dest);
        e.tokens = new address[](5);
        for (uint256 i; i < 5; ++i) e.tokens[i] = address(usdc);
        _expectFail(_op(pk, e, pm, 1e6, address(usdc)), _pmRevert(abi.encodeWithSelector(SweepPaymaster.NotASweep.selector)));
    }

    function test_rejectsWhenReserveNotForThisPaymaster() public {
        uint256 pk = _stealthPk(9);
        _stealth(pk, 100e6, 0);
        StealthSweepAccount.Exit memory e = _exit(dest);
        e.reserveFor = address(0xdead);
        _expectFail(_op(pk, e, pm, 1e6, address(usdc)), _pmRevert(abi.encodeWithSelector(SweepPaymaster.NotASweep.selector)));
    }

    function test_rejectsSenderNotDelegatedToStealthAccount() public {
        uint256 pk = _stealthPk(10);
        address s = vm.addr(pk);
        usdc.mint(s, 100e6);
        vm.signAndAttachDelegation(address(new EvilAccount()), pk);
        _expectFail(_op(pk, _exit(dest), pm, 1e6, address(usdc)), _pmRevert(abi.encodeWithSelector(SweepPaymaster.NotASweep.selector)));
    }

    function test_rejectsWhenStealthCannotCoverFee() public {
        uint256 pk = _stealthPk(11);
        _stealth(pk, 0.3e6, 0);
        _expectFail(_op(pk, _exit(dest), pm, 0.5e6, address(usdc)), _pmRevert(abi.encodeWithSelector(SweepPaymaster.InsufficientBalance.selector)));
    }

    /// S mode: a failing sweep still pays (approval happens before the try/catch sweep), so it is not
    /// a strike and the sender may retry. Strikes for unpaid ops are covered in Kernel4337.t.sol.
    function test_failedSweepsArePaidNotStruck() public {
        uint256 pk = _stealthPk(12);
        address s = _stealth(pk, 100e6, 1);
        StealthSweepAccount.Exit memory e = _exit(address(new RejectEth()));
        e.sweepEth = true;
        _handle(_op(pk, e, pm, 0.5e6, address(usdc)));
        _handle(_op(pk, e, pm, 0.5e6, address(usdc)));
        assertEq(pm.strikes(s), 0);
        (, uint96 collected,, uint32 failed) = pm.totals();
        assertEq(collected, 1e6);
        assertEq(failed, 0);
        // the retry with a good destination goes through
        _handle(_op(pk, _exit(dest), pm, 0.5e6, address(usdc)));
        assertEq(usdc.balanceOf(dest), 98.5e6);
    }

    function test_badPaymasterDataLength() public {
        uint256 pk = _stealthPk(13);
        _stealth(pk, 100e6, 0);
        PackedUserOperation memory op = _op(pk, _exit(dest), pm, 0.5e6, address(usdc));
        op.paymasterAndData = abi.encodePacked(op.paymasterAndData, hex"00");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, ep.getUserOpHash(op));
        op.signature = abi.encodePacked(r, s, v);
        _expectFail(op, _pmRevert(abi.encodeWithSelector(SweepPaymaster.BadPaymasterData.selector)));
    }

    // ------------------------------------------------------------------ signer mode (real verifying path)

    function test_signerModeAcceptsSponsorSignature() public {
        pm = _newPm(vm.addr(signerPk));
        uint256 pk = _stealthPk(14);
        _stealth(pk, 100e6, 0);
        validUntil = uint48(block.timestamp + 600);
        _handle(_op(pk, _exit(dest), pm, 0.5e6, address(usdc)));
        assertEq(usdc.balanceOf(dest), 99.5e6);
    }

    function test_signerModeRejectsForeignSignature() public {
        pm = _newPm(vm.addr(signerPk));
        signerPk = 0xBAD;
        uint256 pk = _stealthPk(15);
        _stealth(pk, 100e6, 0);
        _expectFail(_op(pk, _exit(dest), pm, 0.5e6, address(usdc)), abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, "AA34 signature error"));
    }

    function test_signerModeRejectsExpiredWindow() public {
        pm = _newPm(vm.addr(signerPk));
        uint256 pk = _stealthPk(16);
        _stealth(pk, 100e6, 0);
        vm.warp(10_000);
        validUntil = uint48(block.timestamp - 1);
        _expectFail(
            _op(pk, _exit(dest), pm, 0.5e6, address(usdc)),
            abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, "AA32 paymaster expired or not due")
        );
    }

    function test_signerSignatureDoesNotCoverAnotherOp() public {
        pm = _newPm(vm.addr(signerPk));
        uint256 pk = _stealthPk(17);
        _stealth(pk, 100e6, 0);
        PackedUserOperation memory op = _op(pk, _exit(dest), pm, 0.5e6, address(usdc));
        // swap the destination but keep the sponsor signature
        StealthSweepAccount.Exit memory other = _exit(makeAddr("other"));
        other.reserveAmount = 0.5e6;
        op.callData = abi.encodeCall(StealthSweepAccount.exit, (other));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, ep.getUserOpHash(op));
        op.signature = abi.encodePacked(r, s, v);
        _expectFail(op, abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, "AA34 signature error"));
    }

    // ------------------------------------------------------------------ accounting

    function test_withdrawFeesBoundedByCollected() public {
        uint256 pk = _stealthPk(18);
        _stealth(pk, 100e6, 0);
        _handle(_op(pk, _exit(dest), pm, 0.5e6, address(usdc)));
        usdc.mint(address(pm), 7e6); // stray transfer is not "collected"
        vm.expectRevert(SweepPaymaster.ExceedsCollected.selector);
        pm.withdrawFees(address(this), 0.6e6);
        pm.withdrawFees(address(this), 0.5e6);
        assertEq(usdc.balanceOf(address(this)), 0.5e6);
        vm.prank(makeAddr("stranger"));
        vm.expectRevert();
        pm.withdrawFees(address(this), 0);
    }

    function test_accountRejectsCallsNotFromEntryPoint() public {
        uint256 pk = _stealthPk(19);
        address s = _stealth(pk, 100e6, 0);
        vm.expectRevert(StealthSweepAccount.NotEntryPoint.selector);
        StealthSweepAccount(payable(s)).exit(_exit(makeAddr("thief")));
    }

    function test_badStealthSignatureRejected() public {
        uint256 pk = _stealthPk(20);
        _stealth(pk, 100e6, 0);
        PackedUserOperation memory op = _op(pk, _exit(dest), pm, 0.5e6, address(usdc));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xBAD, ep.getUserOpHash(op));
        op.signature = abi.encodePacked(r, s, v);
        _expectFail(op, abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, "AA24 signature error"));
    }
}
