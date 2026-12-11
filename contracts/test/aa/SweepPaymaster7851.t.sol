// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "../Base.t.sol";
import {StealthSweepAccount} from "../../src/aa/StealthSweepAccount.sol";
import {SweepPaymaster} from "../../src/aa/SweepPaymaster.sol";
import {EntryPoint} from "account-abstraction/core/EntryPoint.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";

/// revm refuses 0xef0101 code, so the harness reports recorded indicators the way an EIP-7851 fork would.
contract SweepPaymaster7851Harness is SweepPaymaster {
    mapping(address => bytes) public indicatorOf;

    constructor(IEntryPoint ep, Config memory c) SweepPaymaster(ep, c) {}

    function setCode(address a, bytes calldata code) external {
        indicatorOf[a] = code;
    }

    function _codeOf(address a) internal view override returns (bytes memory) {
        bytes memory c = indicatorOf[a];
        return c.length != 0 ? c : a.code;
    }
}

/// Point 27 / GB-352: SweepPaymaster._delegatesTo must accept EIP-7851 (0xef0101) senders, not only 0xef0100.
contract SweepPaymaster7851Test is Base {
    EntryPoint ep;
    StealthSweepAccount acct;
    SweepPaymaster7851Harness pm;
    address dest = makeAddr("fresh-destination");

    function setUp() public {
        _baseSetUp();
        ep = new EntryPoint();
        acct = new StealthSweepAccount(address(ep));
        pm = new SweepPaymaster7851Harness(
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
                signer: address(0)
            })
        );
    }

    function _call(uint256 fee) internal view returns (bytes memory) {
        StealthSweepAccount.Exit memory e;
        e.to = dest;
        e.tokens = _tokens1();
        e.reserveToken = address(usdc);
        e.reserveFor = address(pm);
        e.reserveAmount = fee;
        return abi.encodeCall(StealthSweepAccount.exit, (e));
    }

    function test_7851_ef0101_toImpl_isSponsoredSweep() public {
        address s = makeAddr("migrated-stealth");
        pm.setCode(s, abi.encodePacked(hex"ef0101", address(acct)));
        assertEq(uint8(pm.sweepMode(s, _call(0.5e6), 0.5e6)), uint8(SweepPaymaster.Mode.Stealth));
        assertTrue(pm.isSponsoredSweep(s, _call(0.5e6), 0.5e6));
    }

    function test_7702_ef0100_toImpl_stillSponsored() public {
        address s = makeAddr("delegated-stealth");
        pm.setCode(s, abi.encodePacked(hex"ef0100", address(acct)));
        assertEq(uint8(pm.sweepMode(s, _call(0.5e6), 0.5e6)), uint8(SweepPaymaster.Mode.Stealth));
    }

    function test_real7702Delegation_stillSponsored() public {
        uint256 pk = _stealthPk(7);
        address s = vm.addr(pk);
        vm.signAndAttachDelegation(address(acct), pk);
        assertTrue(pm.isSponsoredSweep(s, _call(0.5e6), 0.5e6));
    }

    function test_ef0101_toOtherImpl_refused() public {
        address s = makeAddr("other-impl");
        pm.setCode(s, abi.encodePacked(hex"ef0101", makeAddr("evil-impl")));
        assertEq(uint8(pm.sweepMode(s, _call(0.5e6), 0.5e6)), uint8(SweepPaymaster.Mode.None));
    }

    function test_unknownPrefixes_refused() public {
        address s = makeAddr("weird");
        bytes3[4] memory bad = [bytes3(0xef0102), bytes3(0xef0000), bytes3(0xee0101), bytes3(0x000000)];
        for (uint256 i = 0; i < bad.length; i++) {
            pm.setCode(s, abi.encodePacked(bad[i], address(acct)));
            assertEq(uint8(pm.sweepMode(s, _call(0.5e6), 0.5e6)), uint8(SweepPaymaster.Mode.None));
        }
        pm.setCode(s, abi.encodePacked(hex"ef0101", address(acct), hex"00")); // 24 bytes
        assertEq(uint8(pm.sweepMode(s, _call(0.5e6), 0.5e6)), uint8(SweepPaymaster.Mode.None));
    }

    function test_plainEoa_refused() public {
        assertEq(uint8(pm.sweepMode(makeAddr("eoa"), _call(0.5e6), 0.5e6)), uint8(SweepPaymaster.Mode.None));
    }
}
