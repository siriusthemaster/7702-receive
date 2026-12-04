// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "./Base.t.sol";
import {StealthSweepCore} from "../src/StealthSweepCore.sol";
import {PrivateReceiveModule} from "../src/PrivateReceiveModule.sol";
import {MockAccount7579} from "./mocks/MockAccount7579.sol";

contract PrivateReceiveModuleTest is Base {
    PrivateReceiveModule module;
    MockAccount7579 acct;
    address owner = makeAddr("owner");

    function setUp() public {
        _baseSetUp();
        module = new PrivateReceiveModule(address(drainImpl), address(registry));
        acct = new MockAccount7579(owner);
        vm.prank(owner);
        acct.installModule(2, address(module), abi.encode(meta, uint16(100), address(0)));
    }

    function test_installRegistersMetaForAccount() public view {
        assertEq(registry.stealthMetaAddressOf(address(acct), 1), meta);
        assertTrue(module.isInitialized(address(acct)));
        assertTrue(module.isModuleType(2));
        assertFalse(module.isModuleType(1));
        assertEq(module.policyOf(address(acct)).feeCapBps, 100);
    }

    function test_doubleInstallReverts() public {
        vm.prank(address(acct));
        vm.expectRevert(abi.encodeWithSelector(PrivateReceiveModule.AlreadyInstalled.selector, address(acct)));
        module.onInstall(abi.encode(meta, uint16(100), address(0)));
    }

    function test_sponsorBatchSweepIntoSmartAccount() public {
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](4);
        for (uint256 i; i < 4; ++i) {
            uint256 pk = _stealthPk(100 + i);
            _fundStealth(pk, 25e6, 0.001 ether);
            d[i] = _item(pk, address(acct), true);
        }
        vm.prank(sponsor);
        module.batchSweep(address(acct), d, _noPermits(), StealthSweepCore.Fee(address(usdc), 1e6));
        assertEq(usdc.balanceOf(address(acct)), 99e6);
        assertEq(usdc.balanceOf(sponsor), 1e6);
        assertEq(address(acct).balance, 0.004 ether);
    }

    function test_drainSignedForOtherAccountCannotLandHere() public {
        MockAccount7579 evil = new MockAccount7579(sponsor);
        vm.prank(sponsor);
        evil.installModule(2, address(module), abi.encode(bytes(""), uint16(2000), address(0)));
        uint256 pk = _stealthPk(200);
        _fundStealth(pk, 25e6, 0);
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
        d[0] = _item(pk, address(acct), false); // signed for acct
        vm.prank(sponsor);
        vm.expectRevert(); // BadSignature inside the stealth EOA
        module.batchSweep(address(evil), d, _noPermits(), StealthSweepCore.Fee(address(0), 0));
    }

    function test_permitOnlyFromAccount() public {
        uint256 pk = _stealthPk(300);
        usdc.mint(vm.addr(pk), 10e6);
        StealthSweepCore.PermitItem[] memory p = new StealthSweepCore.PermitItem[](1);
        p[0] = _permitItem(pk, address(module), 10e6);
        vm.prank(sponsor);
        vm.expectRevert(PrivateReceiveModule.PermitNeedsAccount.selector);
        module.batchSweep(address(acct), _noDrains(), p, StealthSweepCore.Fee(address(0), 0));

        // ERC-4337 style: the account itself calls (its UserOp gas paid by a paymaster)
        vm.prank(owner);
        acct.execute(
            address(module),
            0,
            abi.encodeCall(PrivateReceiveModule.batchSweep, (address(acct), _noDrains(), p, StealthSweepCore.Fee(address(0), 0)))
        );
        assertEq(usdc.balanceOf(address(acct)), 10e6);
    }

    function test_notInstalledReverts() public {
        address stranger = makeAddr("stranger");
        vm.expectRevert(abi.encodeWithSelector(PrivateReceiveModule.NotInstalled.selector, stranger));
        module.batchSweep(stranger, _noDrains(), _noPermits(), StealthSweepCore.Fee(address(0), 0));
    }

    function test_uninstallStopsSweeps() public {
        vm.prank(owner);
        acct.uninstallModule(2, address(module), "");
        assertFalse(module.isInitialized(address(acct)));
        vm.expectRevert(abi.encodeWithSelector(PrivateReceiveModule.NotInstalled.selector, address(acct)));
        module.batchSweep(address(acct), _noDrains(), _noPermits(), StealthSweepCore.Fee(address(0), 0));
    }

    function test_feeCapEnforcedForModule() public {
        uint256 pk = _stealthPk(400);
        _fundStealth(pk, 100e6, 0);
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
        d[0] = _item(pk, address(acct), false);
        vm.prank(sponsor);
        vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.FeeTooHigh.selector, 5e6, 1e6));
        module.batchSweep(address(acct), d, _noPermits(), StealthSweepCore.Fee(address(usdc), 5e6));
    }

    function test_installWithLittleGasStillStoresPolicyAndSyncFinishes() public {
        MockAccount7579 a2 = new MockAccount7579(owner);
        vm.prank(owner);
        a2.installModule{gas: 400_000}(2, address(module), abi.encode(meta, uint16(100), address(0)));
        assertTrue(module.isInitialized(address(a2)));
        assertEq(module.metaOf(address(a2)), meta);
        module.syncRegistry(address(a2)); // permissionless fallback
        assertEq(registry.stealthMetaAddressOf(address(a2), 1), meta);
    }
}
