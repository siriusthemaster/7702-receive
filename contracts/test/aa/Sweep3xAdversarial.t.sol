// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "../Base.t.sol";
import {StealthSweepAccount} from "../../src/aa/StealthSweepAccount.sol";
import {SweepPaymaster} from "../../src/aa/SweepPaymaster.sol";
import {StealthSweep7702} from "../../src/vendor/StealthSweep7702.sol";
import {StealthSweepCore} from "../../src/StealthSweepCore.sol";
import {PrivateReceive7702} from "../../src/PrivateReceive7702.sol";
import {EntryPoint} from "account-abstraction/core/EntryPoint.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {IPaymaster} from "account-abstraction/interfaces/IPaymaster.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";

/// @dev ERC-20 shaped token. On the first transfer or transferFrom it fires a list of nested calls and
/// records whether each one succeeded and what it returned.
contract HookToken {
    address[] public targets;
    bytes[] public datas;
    bool public armed;
    uint256 public n;
    uint256 public okBits;
    bytes32 public sels; // first 4 bytes of each return, 8 slots of 4 bytes

    function arm(address[] calldata t, bytes[] calldata d) external {
        delete targets;
        delete datas;
        for (uint256 i; i < t.length; ++i) {
            targets.push(t[i]);
            datas.push(d[i]);
        }
        armed = true;
    }

    function ranOk(uint256 i) external view returns (bool) {
        return (okBits >> i) & 1 == 1;
    }

    function selOf(uint256 i) external view returns (bytes4) {
        return bytes4(sels << (32 * i));
    }

    function balanceOf(address) external pure returns (uint256) {
        return 1e12;
    }

    function approve(address, uint256) external pure returns (bool) {
        return true;
    }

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
        uint256 bits;
        bytes32 sl;
        uint256 len = targets.length;
        for (uint256 i; i < len; ++i) {
            (bool o, bytes memory r) = targets[i].call(datas[i]);
            if (o) bits |= (1 << i);
            if (r.length >= 4) sl |= bytes32(bytes4(r)) >> (32 * i);
        }
        okBits = bits;
        sels = sl;
        n = len;
    }
}

/// @notice Adversarial negative tests for the 3x sweep surface (ERC-4337 StealthSweepAccount plus
/// SweepPaymaster, and the EIP-7702 batch sweep): reentrancy, sponsor fee over-claim, expired deadlines,
/// foreign stealth keys, and a gas and refund regression. Local only, disposable keys derived in-test.
contract Sweep3xAdversarialTest is Base {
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
        pm = _mkPm(address(usdc), address(0));
    }

    // ------------------------------------------------------------------ helpers

    function _mkPm(address feeToken, address signer) internal returns (SweepPaymaster p) {
        p = new SweepPaymaster(
            IEntryPoint(address(ep)),
            SweepPaymaster.Config({
                module: address(0),
                sweepSelector: bytes4(0),
                accountImpl: address(acct),
                feeToken: feeToken,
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

    function _exit(address to, SweepPaymaster p, address feeToken, uint256 reserve)
        internal
        view
        returns (StealthSweepAccount.Exit memory e)
    {
        e.to = to;
        e.tokens = _tokens1();
        e.reserveToken = feeToken;
        e.reserveFor = address(p);
        e.reserveAmount = reserve;
    }

    function _op(uint256 pk, StealthSweepAccount.Exit memory e, SweepPaymaster p, uint256 fee, address feeToken)
        internal
        view
        returns (PackedUserOperation memory op)
    {
        op.sender = vm.addr(pk);
        op.nonce = ep.getNonce(op.sender, 0);
        op.initCode = abi.encodePacked(MARKER);
        op.callData = abi.encodeCall(StealthSweepAccount.exit, (e));
        op.accountGasLimits = bytes32(uint256(300_000) << 128 | uint256(300_000));
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32(uint256(1 gwei) << 128 | maxFee);
        op.paymasterAndData =
            abi.encodePacked(address(p), uint128(200_000), pmPostOp, feeToken, fee, validUntil, validAfter);
        if (p.SIGNER() != address(0)) {
            bytes32 h = p.getHash(op, feeToken, fee, validUntil, validAfter);
            (uint8 v, bytes32 r, bytes32 s) =
                vm.sign(signerPk, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", h)));
            op.paymasterAndData = abi.encodePacked(op.paymasterAndData, r, s, v);
        }
        _signOp(op, pk);
    }

    function _signOp(PackedUserOperation memory op, uint256 pk) internal view {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, ep.getUserOpHash(op));
        op.signature = abi.encodePacked(r, s, v);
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

    function _failedOp(string memory reason) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, reason);
    }

    function _pmRevert(bytes memory inner) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IEntryPoint.FailedOpWithRevert.selector, 0, "AA33 reverted", inner);
    }

    // ================================================================== 1. reentrancy

    /// A sweep token that calls back into the stealth account from inside transfer. Every entry point
    /// the account has must refuse the nested call, and the outer exit must still finish.
    function test_reentrancy_sweepTokenCannotCallBackIntoAccount() public {
        HookToken rt = new HookToken();
        uint256 pk = _stealthPk(101);
        address s = _stealth(pk, 100e6, 0);

        StealthSweepAccount.Exit memory inner = _exit(makeAddr("thief"), pm, address(usdc), 0);
        address[] memory t = new address[](4);
        bytes[] memory d = new bytes[](4);
        for (uint256 i; i < 4; ++i) t[i] = s;
        d[0] = abi.encodeCall(StealthSweepAccount.exit, (inner));
        d[1] = abi.encodeCall(StealthSweepAccount.sweep, (inner));
        d[2] = abi.encodeCall(StealthSweepAccount.recoveryExit, (inner));
        d[3] = abi.encodeCall(StealthSweepAccount.setRecovery, (makeAddr("thief")));
        rt.arm(t, d);

        StealthSweepAccount.Exit memory e = _exit(dest, pm, address(usdc), 0.5e6);
        e.tokens = new address[](1);
        e.tokens[0] = address(rt); // usdc stays put as the fee reserve
        _handle(_op(pk, e, pm, 0.5e6, address(usdc)));

        assertEq(rt.n(), 4, "hook did not run");
        assertEq(rt.okBits(), 0, "a nested call succeeded");
        assertEq(rt.selOf(0), StealthSweepAccount.NotEntryPoint.selector);
        assertEq(rt.selOf(1), StealthSweepAccount.NotSelf.selector);
        assertEq(rt.selOf(2), StealthSweepAccount.NotRecovery.selector);
        assertEq(rt.selOf(3), StealthSweepAccount.NotEntryPoint.selector);
        assertEq(acct.recovery(), address(0), "implementation storage untouched");
        assertEq(StealthSweepAccount(payable(s)).recovery(), address(0), "no recovery planted");
        assertEq(usdc.balanceOf(address(pm)), 0.5e6, "fee still pulled once");
        assertEq(usdc.balanceOf(makeAddr("thief")), 0);
    }

    /// A fee token that reenters the paymaster and the EntryPoint while postOp pulls the fee.
    function test_reentrancy_feeTokenCannotReenterPaymasterOrEntryPoint() public {
        HookToken rt = new HookToken();
        SweepPaymaster p = _mkPm(address(rt), address(0));
        uint256 pk = _stealthPk(102);
        _stealth(pk, 0, 0);

        PackedUserOperation[] memory none = new PackedUserOperation[](0);
        address[] memory t = new address[](3);
        bytes[] memory d = new bytes[](3);
        t[0] = address(p);
        d[0] = abi.encodeCall(IPaymaster.postOp,(IPaymaster.PostOpMode.opSucceeded, bytes(""), 0, 0));
        t[1] = address(ep);
        d[1] = abi.encodeCall(EntryPoint.handleOps, (none, payable(address(rt))));
        t[2] = address(p);
        d[2] = abi.encodeCall(SweepPaymaster.withdrawFees, (address(rt), 1));
        rt.arm(t, d);
        pmPostOp = 500_000; // the hook writes a few cold slots inside postOp

        StealthSweepAccount.Exit memory e;
        e.to = dest;
        e.reserveToken = address(rt);
        e.reserveFor = address(p);
        e.reserveAmount = 0.5e6;
        PackedUserOperation memory op = _op(pk, e, p, 0.5e6, address(rt));
        // validation needs sender balance >= fee; HookToken.balanceOf is a constant 1e12
        _handle(op);

        assertEq(rt.n(), 3, "hook did not run in postOp");
        assertEq(rt.okBits(), 0, "a nested call succeeded");
        (,, uint32 ops, uint32 failed) = p.totals();
        assertEq(ops, 1);
        assertEq(failed, 0);
        (, uint128 withdrawn) = p.ledger();
        assertEq(withdrawn, 0, "nothing withdrawn by the token");
    }

    // ================================================================== 2. sponsor fee over-claim

    /// Quoted fee above the reserve the key signed: refused before any funds move.
    function test_overclaim_feeAboveSignedReserveRefused() public {
        uint256 pk = _stealthPk(111);
        address s = _stealth(pk, 100e6, 0);
        StealthSweepAccount.Exit memory e = _exit(dest, pm, address(usdc), 0.5e6);
        PackedUserOperation memory op = _op(pk, e, pm, 0.6e6, address(usdc));
        _expectFail(op, _pmRevert(abi.encodeWithSelector(SweepPaymaster.NotASweep.selector)));
        assertEq(usdc.balanceOf(s), 100e6);
        assertEq(usdc.balanceOf(address(pm)), 0);
    }

    /// A reserve larger than the fee: the paymaster takes only the quoted fee, never the whole reserve.
    function test_overclaim_paymasterPullsExactlyTheQuotedFee() public {
        uint256 pk = _stealthPk(112);
        address s = _stealth(pk, 100e6, 0);
        _handle(_op(pk, _exit(dest, pm, address(usdc), 5e6), pm, 0.5e6, address(usdc)));
        assertEq(usdc.balanceOf(address(pm)), 0.5e6, "exactly the fee");
        assertEq(usdc.balanceOf(s), 5e6 - 0.5e6, "rest of the reserve stays with the key holder");
        assertEq(usdc.balanceOf(dest), 95e6);
        (, uint96 collected,,) = pm.totals();
        assertEq(collected, 0.5e6);
    }

    /// Signer mode: raising the fee in paymasterAndData after the sponsor signed it breaks the signature.
    function test_overclaim_signedFeeCannotBeRaisedAfterSigning() public {
        pm = _mkPm(address(usdc), vm.addr(signerPk));
        uint256 pk = _stealthPk(113);
        address s = _stealth(pk, 100e6, 0);
        PackedUserOperation memory op = _op(pk, _exit(dest, pm, address(usdc), 0.9e6), pm, 0.5e6, address(usdc));
        // rewrite the fee word (offset 52 + 20) to 0.9e6, keep the old sponsor signature, re-sign as the key
        bytes memory pd = op.paymasterAndData;
        uint256 newFee = 0.9e6;
        for (uint256 i; i < 32; ++i) pd[72 + i] = bytes1(uint8(newFee >> (8 * (31 - i))));
        op.paymasterAndData = pd;
        _signOp(op, pk);
        _expectFail(op, _failedOp("AA34 signature error"));
        assertEq(usdc.balanceOf(s), 100e6);
    }

    /// The fee floor tracks maxCost: a fee below the quote for a high gas price is refused.
    function test_overclaim_feeFloorTracksMaxCost() public {
        uint256 pk = _stealthPk(114);
        _stealth(pk, 100e6, 0);
        maxFee = 40 gwei; // maxCost = 660k gas * 40 gwei = 0.0264 ether -> quote 1.32e6
        PackedUserOperation memory op = _op(pk, _exit(dest, pm, address(usdc), 0.2e6), pm, 0.2e6, address(usdc));
        uint256 req = pm.requiredFee(660_000 * 40 gwei + 200_000 * 40 gwei + uint256(pmPostOp) * 40 gwei);
        _expectFail(
            op,
            _pmRevert(abi.encodeWithSelector(SweepPaymaster.FeeTooLow.selector, 0.2e6, req))
        );
    }

    // ================================================================== 3. expired deadline

    function test_expired_validAfterInTheFutureRefusedThenAccepted() public {
        uint256 pk = _stealthPk(121);
        _stealth(pk, 100e6, 0);
        vm.warp(10_000);
        validAfter = uint48(block.timestamp + 1 hours);
        PackedUserOperation memory op = _op(pk, _exit(dest, pm, address(usdc), 0.5e6), pm, 0.5e6, address(usdc));
        _expectFail(op, _failedOp("AA32 paymaster expired or not due"));
        vm.warp(block.timestamp + 1 hours + 1);
        _handle(op);
        assertEq(usdc.balanceOf(dest), 99.5e6);
    }

    function test_expired_validUntilPassedByBundleTime() public {
        pm = _mkPm(address(usdc), vm.addr(signerPk));
        uint256 pk = _stealthPk(122);
        address s = _stealth(pk, 100e6, 0);
        vm.warp(10_000);
        validUntil = uint48(block.timestamp + 60);
        PackedUserOperation memory op = _op(pk, _exit(dest, pm, address(usdc), 0.5e6), pm, 0.5e6, address(usdc));
        vm.warp(block.timestamp + 61);
        _expectFail(op, _failedOp("AA32 paymaster expired or not due"));
        assertEq(usdc.balanceOf(s), 100e6, "nothing moved");
        assertEq(ep.getNonce(s, 0), 0, "nonce not consumed");
    }

    function test_expired_sweepDeadlineBoundaryAndPast() public {
        uint256 pk = _stealthPk(123);
        address s = _fundStealth(pk, 10e6, 0);
        vm.warp(50_000);
        StealthSweep7702.Sweep memory late = _sweep(s, dest, _tokens1(), false, block.timestamp - 1);
        bytes memory sigLate = _sign(pk, late);
        vm.expectRevert(StealthSweep7702.Expired.selector);
        StealthSweep7702(payable(s)).sweep(late, sigLate);
        assertEq(usdc.balanceOf(s), 10e6);

        StealthSweep7702.Sweep memory edge = _sweep(s, dest, _tokens1(), false, block.timestamp);
        StealthSweep7702(payable(s)).sweep(edge, _sign(pk, edge)); // deadline == now is still valid
        assertEq(usdc.balanceOf(dest), 10e6);
    }

    function test_expired_setRecoveryDeadlinePast() public {
        uint256 pk = _stealthPk(124);
        address s = _fundStealth(pk, 0, 0);
        vm.warp(50_000);
        address r = makeAddr("recovery");
        bytes32 dg = StealthSweep7702(payable(s)).setRecoveryDigest(r, 0, block.timestamp - 1);
        (uint8 v, bytes32 rr, bytes32 ss) = vm.sign(pk, dg);
        vm.expectRevert(StealthSweep7702.Expired.selector);
        StealthSweep7702(payable(s)).setRecovery(r, 0, block.timestamp - 1, abi.encodePacked(rr, ss, v));
        assertEq(StealthSweep7702(payable(s)).recovery(), address(0));
    }

    function test_expired_batchSweepItemRevertsWholeBatch() public {
        PrivateReceive7702 main = _delegateMain(0xA11CE);
        uint256 pkA = _stealthPk(125);
        uint256 pkB = _stealthPk(126);
        _fundStealth(pkA, 100e6, 0);
        _fundStealth(pkB, 100e6, 0);
        vm.warp(50_000);
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](2);
        d[0] = _item(pkA, address(main), false);
        StealthSweep7702.Sweep memory sw = _sweep(vm.addr(pkB), address(main), _tokens1(), false, block.timestamp - 1);
        d[1] = StealthSweepCore.SweepItem(vm.addr(pkB), sw, _sign(pkB, sw));
        vm.prank(sponsor);
        vm.expectRevert(StealthSweep7702.Expired.selector);
        main.batchSweep(d, _noPermits(), StealthSweepCore.Fee(address(usdc), 1e6));
        assertEq(usdc.balanceOf(vm.addr(pkA)), 100e6, "first item rolled back too");
        assertEq(usdc.balanceOf(address(main)), 0);
    }

    // ================================================================== 4. foreign stealth key

    /// Key B is a valid delegated stealth key too, but its signature must not move A's funds.
    function test_foreignKey_otherStealthKeySignatureRejected() public {
        uint256 pkA = _stealthPk(131);
        uint256 pkB = _stealthPk(132);
        address a = _stealth(pkA, 100e6, 0);
        _stealth(pkB, 100e6, 0);
        PackedUserOperation memory op = _op(pkA, _exit(dest, pm, address(usdc), 0.5e6), pm, 0.5e6, address(usdc));
        _signOp(op, pkB);
        _expectFail(op, _failedOp("AA24 signature error"));
        assertEq(usdc.balanceOf(a), 100e6);
        assertEq(usdc.balanceOf(dest), 0);
    }

    /// A signature made for A's op cannot be reused on a copy of the op addressed to B.
    function test_foreignKey_signatureNotReusableOnAnotherSender() public {
        uint256 pkA = _stealthPk(133);
        uint256 pkB = _stealthPk(134);
        _stealth(pkA, 100e6, 0);
        address b = _stealth(pkB, 100e6, 0);
        PackedUserOperation memory opA = _op(pkA, _exit(dest, pm, address(usdc), 0.5e6), pm, 0.5e6, address(usdc));
        PackedUserOperation memory opB = _op(pkB, _exit(dest, pm, address(usdc), 0.5e6), pm, 0.5e6, address(usdc));
        opB.signature = opA.signature;
        _expectFail(opB, _failedOp("AA24 signature error"));
        assertEq(usdc.balanceOf(b), 100e6);
    }

    function test_foreignKey_legacySweepSignedByOtherKeyRejected() public {
        uint256 pkA = _stealthPk(135);
        uint256 pkB = _stealthPk(136);
        address a = _fundStealth(pkA, 10e6, 0);
        address b = _fundStealth(pkB, 10e6, 0);
        StealthSweep7702.Sweep memory swA = _sweep(a, dest, _tokens1(), false, block.timestamp + 1 hours);
        StealthSweep7702.Sweep memory swB = _sweep(b, dest, _tokens1(), false, block.timestamp + 1 hours);
        bytes memory bSignsA = _sign(pkB, swA); // B signs A's digest
        bytes memory aSignsA = _sign(pkA, swA); // A's valid signature for A's own digest
        vm.expectRevert(StealthSweep7702.BadSignature.selector);
        StealthSweep7702(payable(a)).sweep(swA, bSignsA);
        vm.expectRevert(StealthSweep7702.BadSignature.selector);
        StealthSweep7702(payable(b)).sweep(swB, aSignsA);
        assertEq(usdc.balanceOf(dest), 0);
    }

    function test_foreignKey_accountEntryPointsRefuseStrangers() public {
        uint256 pk = _stealthPk(137);
        address s = _stealth(pk, 100e6, 0);
        address stranger = makeAddr("stranger");
        StealthSweepAccount.Exit memory e = _exit(stranger, pm, address(usdc), 0);
        vm.startPrank(stranger);
        vm.expectRevert(StealthSweepAccount.NotEntryPoint.selector);
        StealthSweepAccount(payable(s)).setRecovery(stranger);
        vm.expectRevert(StealthSweepAccount.NotRecovery.selector);
        StealthSweepAccount(payable(s)).recoveryExit(e);
        vm.expectRevert(StealthSweepAccount.NotSelf.selector);
        StealthSweepAccount(payable(s)).sweep(e);
        vm.stopPrank();
        assertEq(usdc.balanceOf(s), 100e6);
    }

    /// A permit signed by a key other than the stealth owner leaves no allowance, so the pull fails.
    function test_foreignKey_permitSignedByOtherKeyRejected() public {
        PrivateReceive7702 main = _delegateMain(0xA11CE);
        uint256 pkOwner = _stealthPk(138);
        uint256 pkForeign = _stealthPk(139);
        address owner = vm.addr(pkOwner);
        usdc.mint(owner, 100e6);
        StealthSweepCore.PermitItem memory p = _permitItem(pkForeign, address(main), 100e6);
        p.stealth = owner; // claim the owner's funds with a foreign signature
        StealthSweepCore.PermitItem[] memory ps = new StealthSweepCore.PermitItem[](1);
        ps[0] = p;
        vm.prank(address(main));
        vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.PermitPullFailed.selector, address(usdc)));
        main.batchSweep(_noDrains(), ps, StealthSweepCore.Fee(address(0), 0));
        assertEq(usdc.balanceOf(owner), 100e6);
    }

    // ================================================================== 5. gas and refund regression

    /// Measured on this tree (local EntryPoint v0.8, forge test): 232523 and 245405 gas. Ceilings leave about 15 percent of room.
    uint256 constant GAS_CEILING_TOKEN_EXIT = 270_000;
    uint256 constant GAS_CEILING_FAILED_SWEEP = 285_000;

    function test_gas_tokenExitStaysUnderCeilingAndRefundsUnusedPrefund() public {
        uint256 pk = _stealthPk(141);
        _stealth(pk, 100e6, 0);
        uint256 dep0 = ep.balanceOf(address(pm));
        uint256 g = _handle(_op(pk, _exit(dest, pm, address(usdc), 0.5e6), pm, 0.5e6, address(usdc)));
        emit log_named_uint("gas: token exit via paymaster", g);
        assertLt(g, GAS_CEILING_TOKEN_EXIT, "gas regression");

        uint256 drop = dep0 - ep.balanceOf(address(pm));
        uint256 maxCost = (60_000 + 300_000 + 300_000 + 200_000 + uint256(pmPostOp)) * maxFee;
        emit log_named_uint("deposit drop (wei)", drop);
        assertLt(drop, maxCost / 4, "unused prefund must come back to the deposit");
        (uint96 sponsored,,,) = pm.totals();
        assertLe(sponsored, drop);
    }

    function test_gas_failedSweepIsNotMoreExpensiveThanCeilingAndStillPaid() public {
        uint256 pk = _stealthPk(142);
        _stealth(pk, 100e6, 1);
        StealthSweepAccount.Exit memory e = _exit(address(new RejectEthLocal()), pm, address(usdc), 0.5e6);
        e.sweepEth = true;
        uint256 dep0 = ep.balanceOf(address(pm));
        uint256 g = _handle(_op(pk, e, pm, 0.5e6, address(usdc)));
        emit log_named_uint("gas: failed sweep, fee still pulled", g);
        assertLt(g, GAS_CEILING_FAILED_SWEEP, "gas regression");
        assertEq(usdc.balanceOf(address(pm)), 0.5e6);
        assertLt(dep0 - ep.balanceOf(address(pm)), 0.05 ether, "bounded by maxCostPerOp");
    }

    /// With a sweep that moves tokens only, the stealth key never holds ETH and never gets one.
    function test_gas_sponsoredExitLeavesNoEthResidue() public {
        uint256 pk = _stealthPk(143);
        address s = _stealth(pk, 100e6, 0);
        _handle(_op(pk, _exit(dest, pm, address(usdc), 0.5e6), pm, 0.5e6, address(usdc)));
        assertEq(s.balance, 0);
        assertEq(usdc.allowance(s, address(pm)), 0, "allowance consumed by the pull");
    }

    // ------------------------------------------------------------------ batch helper

    function _delegateMain(uint256 mainPk) internal returns (PrivateReceive7702 main) {
        PrivateReceive7702 impl = new PrivateReceive7702(address(drainImpl), address(registry));
        address a = vm.addr(mainPk);
        vm.signAndAttachDelegation(address(impl), mainPk);
        vm.prank(a);
        PrivateReceive7702(payable(a)).setup(meta, 2000, address(0));
        main = PrivateReceive7702(payable(a));
    }
}

contract RejectEthLocal {
    receive() external payable {
        revert("no");
    }
}
