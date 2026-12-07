// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "../Base.t.sol";
import {StealthSweep7702} from "../../src/vendor/StealthSweep7702.sol";
import {StealthSweepAccount} from "../../src/aa/StealthSweepAccount.sol";
import {SweepPaymaster} from "../../src/aa/SweepPaymaster.sol";
import {EntryPoint} from "account-abstraction/core/EntryPoint.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";

/// Behavioral probe (EIP-8151 direction): every ecrecover this repo accepts must also look at the
/// recovered account's raw code. A signature counts only while that code is empty or an EIP-7702
/// designator (`0xef0100 || delegate`). Once the account has other code (for example after a
/// post-quantum migration), the old ECDSA key must stop authorizing.
///
/// For the two self-signature delegates the signer is `address(this)`, so "signer with other code"
/// is an EIP-1167 proxy that still delegatecalls the old module. For the paymaster the signer is
/// `SIGNER`; validation must not EXTCODESIZE a bare EOA (ERC-7562 OP-041), so anyone may call
/// `revokeSigner` in a regular transaction once SIGNER has non-7702 code, and validation then
/// reads only that flag. Each path has a broken-signature negative control.
contract EcrecoverCodeCheckProbe is Base {
    EntryPoint ep;
    StealthSweepAccount acct;
    SweepPaymaster pm;
    uint256 signerPk = 0x5167E2;
    address signer;
    address dest = makeAddr("fresh-destination");
    address outsider = makeAddr("outsider");

    function setUp() public {
        _baseSetUp();
        ep = new EntryPoint();
        acct = new StealthSweepAccount(address(ep));
        signer = vm.addr(signerPk);
        pm = new SweepPaymaster(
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
    }

    function _proxyCode(address impl) internal pure returns (bytes memory) {
        return abi.encodePacked(hex"363d3d373d3d3d363d73", impl, hex"5af43d82803e903d91602b57fd5bf3");
    }

    function _break(bytes memory sig) internal pure returns (bytes memory b) {
        b = bytes.concat(sig);
        b[10] = bytes1(uint8(b[10]) ^ 0x01);
    }

    function _sweepSig(uint256 pk) internal view returns (StealthSweep7702.Sweep memory sw, bytes memory sig) {
        address s = vm.addr(pk);
        sw = _sweep(s, dest, new address[](0), false, block.timestamp + 1 hours);
        sig = _sign(pk, sw);
    }

    function _accountOp(uint256 pk) internal view returns (PackedUserOperation memory op, bytes32 h) {
        StealthSweepAccount.Exit memory e;
        e.to = dest;
        e.tokens = _tokens1();
        e.reserveToken = address(usdc);
        e.reserveFor = address(pm);
        e.reserveAmount = 0.5e6;
        op.sender = vm.addr(pk);
        op.nonce = ep.getNonce(op.sender, 0);
        op.callData = abi.encodeCall(StealthSweepAccount.exit, (e));
        op.accountGasLimits = bytes32(uint256(300_000) << 128 | uint256(300_000));
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32(uint256(1 gwei) << 128 | uint256(2 gwei));
        op.paymasterAndData =
            abi.encodePacked(address(pm), uint128(200_000), uint128(120_000), address(usdc), uint256(0.5e6), uint48(0), uint48(0));
        bytes32 ph = pm.getHash(op, address(usdc), 0.5e6, 0, 0);
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(signerPk, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", ph)));
        op.paymasterAndData = abi.encodePacked(op.paymasterAndData, r, s, v);
        h = ep.getUserOpHash(op);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(pk, h);
        op.signature = abi.encodePacked(r2, s2, v2);
    }

    function _pmSigFailed(PackedUserOperation memory op) internal returns (bool) {
        vm.prank(address(ep));
        (, uint256 vd) = pm.validatePaymasterUserOp(op, bytes32(0), 0.001 ether);
        return uint160(vd) == 1;
    }

    function test_sweep7702_delegatedSignerAccepted() public {
        uint256 pk = _stealthPk(1);
        _fundStealth(pk, 0, 0);
        (StealthSweep7702.Sweep memory sw, bytes memory sig) = _sweepSig(pk);
        vm.prank(outsider);
        StealthSweep7702(payable(vm.addr(pk))).sweep(sw, sig);
        assertEq(StealthSweep7702(payable(vm.addr(pk))).sweepNonce(), 1);
    }

    function test_sweep7702_signerWithOtherCodeRejected() public {
        uint256 pk = _stealthPk(2);
        address s = vm.addr(pk);
        vm.etch(s, _proxyCode(address(drainImpl)));
        (StealthSweep7702.Sweep memory sw, bytes memory sig) = _sweepSig(pk);
        vm.prank(outsider);
        vm.expectRevert(StealthSweep7702.BadSignature.selector);
        StealthSweep7702(payable(s)).sweep(sw, sig);
    }

    function test_sweep7702_brokenSignatureRejected() public {
        uint256 pk = _stealthPk(3);
        _fundStealth(pk, 0, 0);
        (StealthSweep7702.Sweep memory sw, bytes memory sig) = _sweepSig(pk);
        vm.prank(outsider);
        vm.expectRevert(StealthSweep7702.BadSignature.selector);
        StealthSweep7702(payable(vm.addr(pk))).sweep(sw, _break(sig));
    }

    function test_account_delegatedSignerAccepted() public {
        uint256 pk = _stealthPk(4);
        vm.signAndAttachDelegation(address(acct), pk);
        (PackedUserOperation memory op, bytes32 h) = _accountOp(pk);
        vm.prank(address(ep));
        assertEq(StealthSweepAccount(payable(vm.addr(pk))).validateUserOp(op, h, 0), 0);
    }

    function test_account_signerWithOtherCodeRejected() public {
        uint256 pk = _stealthPk(5);
        vm.etch(vm.addr(pk), _proxyCode(address(acct)));
        (PackedUserOperation memory op, bytes32 h) = _accountOp(pk);
        vm.prank(address(ep));
        assertEq(StealthSweepAccount(payable(vm.addr(pk))).validateUserOp(op, h, 0), 1);
    }

    function test_account_brokenSignatureRejected() public {
        uint256 pk = _stealthPk(6);
        vm.signAndAttachDelegation(address(acct), pk);
        (PackedUserOperation memory op, bytes32 h) = _accountOp(pk);
        op.signature = _break(op.signature);
        vm.prank(address(ep));
        assertEq(StealthSweepAccount(payable(vm.addr(pk))).validateUserOp(op, h, 0), 1);
    }

    function _pmOp() internal returns (PackedUserOperation memory op) {
        uint256 pk = _stealthPk(7);
        usdc.mint(vm.addr(pk), 10e6);
        vm.signAndAttachDelegation(address(acct), pk);
        (op,) = _accountOp(pk);
    }

    function test_paymaster_signerEmptyCodeAccepted() public {
        PackedUserOperation memory op = _pmOp();
        assertEq(signer.code.length, 0);
        assertFalse(_pmSigFailed(op));
    }

    function test_paymaster_signerWithStopCodeRejectedAfterRevoke() public {
        PackedUserOperation memory op = _pmOp();
        vm.etch(signer, hex"00");
        vm.prank(outsider);
        pm.revokeSigner();
        assertTrue(pm.signerRevoked());
        assertTrue(_pmSigFailed(op));
    }

    function test_paymaster_revokeRefusedWhileSignerIsEoaOrDelegated() public {
        vm.expectRevert(SweepPaymaster.SignerStillEcdsa.selector);
        pm.revokeSigner();
        vm.signAndAttachDelegation(address(acct), signerPk);
        vm.expectRevert(SweepPaymaster.SignerStillEcdsa.selector);
        pm.revokeSigner();
        assertFalse(pm.signerRevoked());
    }

    function test_paymaster_brokenSignatureRejected() public {
        PackedUserOperation memory op = _pmOp();
        bytes memory d = op.paymasterAndData;
        d[d.length - 40] = bytes1(uint8(d[d.length - 40]) ^ 0x01);
        op.paymasterAndData = d;
        assertTrue(_pmSigFailed(op));
    }
}
