// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "../Base.t.sol";
import {StealthSweepCore} from "../../src/StealthSweepCore.sol";
import {PrivateReceiveModule} from "../../src/PrivateReceiveModule.sol";
import {SweepPaymaster} from "../../src/aa/SweepPaymaster.sol";
import {EntryPoint} from "account-abstraction/core/EntryPoint.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {IEntryPoint as IEP} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {KernelFactory} from "kernel/KernelFactory.sol";
import {KernelUUPS} from "kernel/KernelUUPS.sol";
import {KernelImmutableECDSA} from "kernel/KernelImmutableECDSA.sol";
import {Install} from "kernel/types/Structs.sol";

/// Real Kernel v4 account + real EntryPoint v0.8 + SweepPaymaster, bundled by direct handleOps.
contract Kernel4337Test is Base {
    EntryPoint ep;
    KernelFactory factory;
    PrivateReceiveModule module;
    SweepPaymaster pm;
    uint256 ownerPk = 0x0DDBA11;
    address owner;
    address bundler = makeAddr("bundler");
    address account;
    Install[] pkgs;

    function setUp() public {
        _baseSetUp();
        ep = new EntryPoint();
        factory = new KernelFactory(new KernelUUPS(IEntryPoint(address(ep))), new KernelImmutableECDSA(IEntryPoint(address(ep))));
        module = new PrivateReceiveModule(address(drainImpl), address(registry));
        pm = new SweepPaymaster(IEntryPoint(address(ep)), address(module), PrivateReceiveModule.batchSweep.selector, address(usdc), 0.1e6);
        pm.deposit{value: 1 ether}();
        owner = vm.addr(ownerPk);
        pkgs.push(Install(2, address(module), abi.encode(meta, uint16(100), address(0)), ""));
        account = factory.getECDSAAddress(owner, pkgs, 0);
    }

    function _execBatch(SweepPaymaster.Execution[] memory ex) internal pure returns (bytes memory) {
        bytes32 mode = bytes32(bytes1(0x01));
        return abi.encodeWithSignature("execute(bytes32,bytes)", mode, abi.encode(ex));
    }

    function _op(bytes memory initCode, bytes memory callData) internal view returns (PackedUserOperation memory op) {
        op.sender = account;
        op.nonce = ep.getNonce(account, 0);
        op.initCode = initCode;
        op.callData = callData;
        op.accountGasLimits = bytes32(uint256(1_500_000) << 128 | uint256(1_500_000));
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32(uint256(1 gwei) << 128 | uint256(2 gwei));
        op.paymasterAndData = abi.encodePacked(address(pm), uint128(200_000), uint128(50_000));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerPk, ep.getUserOpHash(op));
        op.signature = abi.encodePacked(r, s, v);
    }

    function _handle(PackedUserOperation memory op) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(bundler, bundler);
        ep.handleOps(ops, payable(bundler));
    }

    function _sweepUserOp(StealthSweepCore.SweepItem[] memory items, StealthSweepCore.PermitItem[] memory permits, uint256 pmFee)
        internal
        view
        returns (bytes memory)
    {
        SweepPaymaster.Execution[] memory ex = new SweepPaymaster.Execution[](2);
        ex[0] = SweepPaymaster.Execution(
            address(module),
            0,
            abi.encodeCall(PrivateReceiveModule.batchSweep, (account, items, permits, StealthSweepCore.Fee(address(0), 0)))
        );
        ex[1] = SweepPaymaster.Execution(address(usdc), 0, abi.encodeWithSelector(0xa9059cbb, address(pm), pmFee));
        return _execBatch(ex);
    }

    function test_counterfactualKernelSweepsViaPaymaster() public {
        // Payments land before the account even exists.
        StealthSweepCore.SweepItem[] memory items = new StealthSweepCore.SweepItem[](3);
        for (uint256 i; i < 3; ++i) {
            uint256 pk = _stealthPk(500 + i);
            _fundStealth(pk, 50e6, 0);
            items[i] = _item(pk, account, false);
        }
        uint256 pk4 = _stealthPk(600);
        usdc.mint(vm.addr(pk4), 20e6); // permit-only stealth: no 7702 at all
        StealthSweepCore.PermitItem[] memory permits = new StealthSweepCore.PermitItem[](1);
        permits[0] = _permitItem(pk4, address(module), 20e6);

        bytes memory initCode = abi.encodePacked(address(factory), abi.encodeCall(KernelFactory.deployECDSA, (owner, pkgs, 0)));
        uint256 dep0 = ep.balanceOf(address(pm));
        _handle(_op(initCode, _sweepUserOp(items, permits, 0.5e6)));

        assertGt(account.code.length, 0, "deployed");
        assertTrue(module.isInitialized(account));
        assertEq(usdc.balanceOf(account), 170e6 - 0.5e6);
        assertEq(usdc.balanceOf(address(pm)), 0.5e6);
        assertEq(account.balance, 0, "account never held ETH");
        assertLt(ep.balanceOf(address(pm)), dep0, "paymaster paid gas");
    }

    function test_syncRegistryAfterKernelInstall() public {
        factory.deployECDSA(owner, pkgs, 0);
        // Kernel v4 runs onInstall before the executor is live, so registration is finished here.
        assertEq(registry.stealthMetaAddressOf(account, 1).length, 0);
        module.syncRegistry(account);
        assertEq(registry.stealthMetaAddressOf(account, 1), meta);
    }

    function test_sponsorPathIntoKernelWithAccountFee() public {
        factory.deployECDSA(owner, pkgs, 0);
        StealthSweepCore.SweepItem[] memory items = new StealthSweepCore.SweepItem[](2);
        for (uint256 i; i < 2; ++i) {
            uint256 pk = _stealthPk(700 + i);
            _fundStealth(pk, 100e6, 0);
            items[i] = _item(pk, account, false);
        }
        vm.prank(sponsor);
        module.batchSweep(account, items, _noPermits(), StealthSweepCore.Fee(address(usdc), 2e6));
        assertEq(usdc.balanceOf(account), 198e6);
        assertEq(usdc.balanceOf(sponsor), 2e6);
    }

    function test_paymasterRejectsNonSweep() public {
        factory.deployECDSA(owner, pkgs, 0);
        usdc.mint(account, 10e6);
        SweepPaymaster.Execution[] memory ex = new SweepPaymaster.Execution[](2);
        ex[0] = SweepPaymaster.Execution(address(usdc), 0, abi.encodeWithSelector(0xa9059cbb, sponsor, 10e6));
        ex[1] = SweepPaymaster.Execution(address(usdc), 0, abi.encodeWithSelector(0xa9059cbb, address(pm), 1e6));
        PackedUserOperation memory op = _op("", _execBatch(ex));
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(bundler, bundler);
        vm.expectRevert(
            abi.encodeWithSelector(IEP.FailedOpWithRevert.selector, 0, "AA33 reverted", abi.encodeWithSelector(SweepPaymaster.NotASweep.selector))
        );
        ep.handleOps(ops, payable(bundler));
    }

    function test_paymasterRejectsLowReimbursement() public {
        factory.deployECDSA(owner, pkgs, 0);
        StealthSweepCore.SweepItem[] memory items = new StealthSweepCore.SweepItem[](0);
        PackedUserOperation memory op = _op("", _sweepUserOp(items, _noPermits(), 0.01e6));
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(bundler, bundler);
        vm.expectRevert(
            abi.encodeWithSelector(IEP.FailedOpWithRevert.selector, 0, "AA33 reverted", abi.encodeWithSelector(SweepPaymaster.NotASweep.selector))
        );
        ep.handleOps(ops, payable(bundler));
    }

    function test_badOwnerSignatureRejected() public {
        factory.deployECDSA(owner, pkgs, 0);
        StealthSweepCore.SweepItem[] memory items = new StealthSweepCore.SweepItem[](0);
        PackedUserOperation memory op = _op("", _sweepUserOp(items, _noPermits(), 0.5e6));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xBAD, ep.getUserOpHash(op));
        op.signature = abi.encodePacked(r, s, v);
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(bundler, bundler);
        vm.expectRevert(abi.encodeWithSelector(IEP.FailedOp.selector, 0, "AA24 signature error"));
        ep.handleOps(ops, payable(bundler));
    }
}
