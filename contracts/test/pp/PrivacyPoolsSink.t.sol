// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {Base} from "../Base.t.sol";
import {StealthSweep7702} from "../../src/vendor/StealthSweep7702.sol";
import {StealthSweepCore} from "../../src/StealthSweepCore.sol";
import {StealthSinkBatcher} from "../../src/StealthSinkBatcher.sol";
import {PrivacyPoolsSink, PPForwarder} from "../../src/sinks/PrivacyPoolsSink.sol";
import {CloneSink} from "../../src/sinks/CloneSink.sol";
import {ProofLib} from "../../lib/pp/src/contracts/lib/ProofLib.sol";
import {AcceptAllVerifier} from "../mocks/AcceptAllVerifier.sol";

import {Entrypoint} from "contracts/Entrypoint.sol";
import {PrivacyPoolSimple} from "contracts/implementations/PrivacyPoolSimple.sol";
import {PrivacyPoolComplex} from "contracts/implementations/PrivacyPoolComplex.sol";
import {IPrivacyPool} from "interfaces/IPrivacyPool.sol";
import {IEntrypoint} from "interfaces/IEntrypoint.sol";
import {IERC20} from "@oz/interfaces/IERC20.sol";
import {ERC1967Proxy} from "@oz/proxy/ERC1967/ERC1967Proxy.sol";

/// Real 0xbow Privacy Pools (Entrypoint behind an ERC1967 proxy, PrivacyPoolSimple, PrivacyPoolComplex).
/// Only the Groth16 verifier is a test stub (AcceptAllVerifier); everything else is production code.
contract PrivacyPoolsSinkTest is Base {
    uint256 constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    address constant NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;

    Entrypoint entry;
    PrivacyPoolSimple ethPool;
    PrivacyPoolComplex tokPool;
    StealthSinkBatcher batcher;
    PrivacyPoolsSink sink;

    function setUp() public {
        _baseSetUp();
        AcceptAllVerifier v = new AcceptAllVerifier();
        entry = Entrypoint(
            payable(address(new ERC1967Proxy(address(new Entrypoint()), abi.encodeCall(Entrypoint.initialize, (address(this), address(this))))))
        );
        ethPool = new PrivacyPoolSimple(address(entry), address(v), address(v));
        tokPool = new PrivacyPoolComplex(address(entry), address(v), address(v), address(usdc));
        entry.registerPool(IERC20(NATIVE), ethPool, 1, 100, 500); // 1% vetting fee
        entry.registerPool(IERC20(address(usdc)), tokPool, 1, 100, 500);
        batcher = new StealthSinkBatcher(address(drainImpl));
        sink = new PrivacyPoolsSink(address(entry));
    }

    function _params(uint256 pre, address recovery) internal pure returns (bytes memory) {
        return abi.encode(pre, recovery);
    }

    function _pre(uint256 i) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode("precommitment", i))) % FIELD;
    }

    /// @dev One swept payment whose `to` is the sink address for (pre, recovery = the stealth address itself).
    function _toPool(uint256 pk, uint256 pre, uint256 usdcAmt, uint256 ethAmt, uint256 fee, bool eth)
        internal
        returns (StealthSweepCore.SweepItem memory it, bytes memory params, address fwd)
    {
        address s = _fundStealth(pk, usdcAmt, ethAmt);
        params = _params(pre, s);
        fwd = sink.sinkAddress(params);
        address[] memory toks = usdcAmt == 0 ? new address[](0) : _tokens1();
        StealthSweep7702.Sweep memory sw = _sweep(s, fwd, toks, eth, block.timestamp + 1 hours);
        if (fee != 0) {
            sw.feeToken = address(usdc);
            sw.fee = fee;
            sw.feeRecipient = sponsor;
        }
        it = StealthSweepCore.SweepItem(s, sw, _sign(pk, sw));
    }

    function _one(StealthSweepCore.SweepItem memory it, bytes memory params, address[] memory settleToks) internal {
        StealthSweepCore.SweepItem[] memory items = new StealthSweepCore.SweepItem[](1);
        items[0] = it;
        bytes[] memory ps = new bytes[](1);
        ps[0] = params;
        vm.prank(sponsor);
        batcher.sweepToSink(items, sink, ps, settleToks);
    }

    function test_threePaymentsIntoRealUsdcPool() public {
        StealthSweepCore.SweepItem[] memory items = new StealthSweepCore.SweepItem[](3);
        bytes[] memory ps = new bytes[](3);
        address[3] memory fwds;
        for (uint256 i; i < 3; ++i) {
            (items[i], ps[i], fwds[i]) = _toPool(_stealthPk(1000 + i), _pre(i), 100e6, 0, 1e6, false);
        }
        vm.recordLogs();
        vm.prank(sponsor);
        batcher.sweepToSink(items, sink, ps, _tokens1());
        Vm.Log[] memory logs = vm.getRecordedLogs();

        uint256 deposited;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(tokPool) && logs[i].topics[0] == IPrivacyPool.Deposited.selector) {
                address depositor = address(uint160(uint256(logs[i].topics[1])));
                (,, uint256 value, uint256 preHash) = abi.decode(logs[i].data, (uint256, uint256, uint256, uint256));
                assertEq(value, 99e6 * 99 / 100, "99 USDC after sweep fee, then 1% vetting");
                assertEq(depositor, fwds[deposited], "depositor is the per-payment clone, not the user");
                assertEq(preHash, _pre(deposited));
                ++deposited;
            }
        }
        assertEq(deposited, 3);
        assertEq(tokPool.currentTreeSize(), 3);
        assertEq(usdc.balanceOf(address(tokPool)), 3 * (99e6 - 99e6 / 100));
        assertEq(usdc.balanceOf(sponsor), 3e6);
        for (uint256 i; i < 3; ++i) {
            assertTrue(entry.usedPrecommitments(_pre(i)));
            assertEq(usdc.balanceOf(fwds[i]), 0);
        }
    }

    function test_ethIntoRealEthPool() public {
        (StealthSweepCore.SweepItem memory it, bytes memory p,) = _toPool(_stealthPk(1100), _pre(50), 0, 2 ether, 0, true);
        address[] memory t = new address[](1); // address(0) = ETH
        _one(it, p, t);
        assertEq(address(ethPool).balance, 2 ether * 99 / 100);
        assertEq(ethPool.currentTreeSize(), 1);
    }

    function _relayData(address recipient) internal view returns (bytes memory) {
        return abi.encode(IEntrypoint.RelayData({recipient: recipient, feeRecipient: sponsor, relayFeeBPS: 100}));
    }

    /// Funds that entered through the sink can leave through the production Entrypoint.relay path.
    function test_depositedNoteWithdrawsThroughEntrypointRelay() public {
        (StealthSweepCore.SweepItem memory it, bytes memory p,) = _toPool(_stealthPk(1200), _pre(60), 100e6, 0, 0, false);
        vm.recordLogs();
        _one(it, p, _tokens1());
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 commitment;
        uint256 value;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(tokPool) && logs[i].topics[0] == IPrivacyPool.Deposited.selector) {
                (commitment,, value,) = abi.decode(logs[i].data, (uint256, uint256, uint256, uint256));
            }
        }
        assertGt(commitment, 0);
        entry.updateRoot(7, "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi");

        address fresh = makeAddr("fresh-withdraw-address");
        IPrivacyPool.Withdrawal memory w = IPrivacyPool.Withdrawal({processooor: address(entry), data: _relayData(fresh)});
        uint256 ctx = uint256(keccak256(abi.encode(w, tokPool.SCOPE()))) % FIELD;
        ProofLib.WithdrawProof memory pr;
        pr.pubSignals = [uint256(111), uint256(222), value, tokPool.currentRoot(), 1, entry.latestRoot(), 1, ctx];
        entry.relay(w, pr, tokPool.SCOPE());
        assertEq(usdc.balanceOf(fresh), value - value / 100);
    }

    function _ragequitProof(uint256 commitment, uint256 value, uint256 label) internal pure returns (ProofLib.RagequitProof memory pr) {
        pr.pubSignals = [commitment, uint256(333), value, label];
    }

    function test_ragequitOnlyByRecoveryAndPaysRecovery() public {
        uint256 pk = _stealthPk(1300);
        (StealthSweepCore.SweepItem memory it, bytes memory p, address fwd) = _toPool(pk, _pre(70), 100e6, 0, 0, false);
        vm.recordLogs();
        _one(it, p, _tokens1());
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 c;
        uint256 label;
        uint256 value;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(tokPool) && logs[i].topics[0] == IPrivacyPool.Deposited.selector) {
                (c, label, value,) = abi.decode(logs[i].data, (uint256, uint256, uint256, uint256));
            }
        }
        address stealth = vm.addr(pk);
        ProofLib.RagequitProof memory pr = _ragequitProof(c, value, label);

        // an observer who copied the proof cannot redirect or trigger it
        vm.prank(sponsor);
        vm.expectRevert(PPForwarder.OnlyRecovery.selector);
        PPForwarder(payable(fwd)).ragequit(address(tokPool), pr);

        // the pool must be the Entrypoint-registered one for its scope
        PrivacyPoolComplex fake = new PrivacyPoolComplex(address(entry), address(1), address(1), address(usdc));
        vm.prank(stealth);
        vm.expectRevert(PPForwarder.UnknownPool.selector);
        PPForwarder(payable(fwd)).ragequit(address(fake), pr);

        vm.prank(stealth);
        PPForwarder(payable(fwd)).ragequit(address(tokPool), pr);
        assertEq(usdc.balanceOf(stealth), value, "ragequit pays the recovery address");
        assertEq(usdc.balanceOf(fwd), 0);
    }

    /// Someone burns the precommitment first. The sweep still lands at the clone, the batcher does not
    /// revert, and only `recovery` can pull the funds out.
    function test_griefedPrecommitmentLeavesFundsRecoverable() public {
        uint256 pre = _pre(80);
        vm.prank(address(this));
        usdc.mint(address(this), 1e6);
        usdc.approve(address(entry), 1e6);
        entry.deposit(IERC20(address(usdc)), 1e6, pre); // griefer uses the precommitment first

        uint256 pk = _stealthPk(1400);
        (StealthSweepCore.SweepItem memory it, bytes memory p, address fwd) = _toPool(pk, pre, 50e6, 0, 0, false);
        _one(it, p, _tokens1());
        assertEq(usdc.balanceOf(fwd), 50e6, "sweep landed, deposit refused");
        assertEq(fwd.code.length, 0, "clone creation reverted together with the failed settle");
        sink.deploy(p); // permissionless, makes the recovery path reachable

        vm.prank(sponsor);
        vm.expectRevert(PPForwarder.OnlyRecovery.selector);
        PPForwarder(payable(fwd)).refund(address(usdc));
        vm.prank(vm.addr(pk));
        PPForwarder(payable(fwd)).refund(address(usdc));
        assertEq(usdc.balanceOf(vm.addr(pk)), 50e6);
    }

    function test_flushOnlyBySink() public {
        (StealthSweepCore.SweepItem memory it, bytes memory p, address fwd) = _toPool(_stealthPk(1500), _pre(90), 5e6, 0, 0, false);
        _one(it, p, _tokens1());
        vm.expectRevert(PPForwarder.OnlySink.selector);
        PPForwarder(payable(fwd)).flush(address(usdc));
    }

    function test_cloneIsTinyAndAddressIsDeterministic() public {
        (StealthSweepCore.SweepItem memory it, bytes memory p, address fwd) = _toPool(_stealthPk(1600), _pre(95), 5e6, 0, 0, false);
        assertEq(fwd.code.length, 0);
        _one(it, p, _tokens1());
        // 1167 proxy with 92 bytes of immutable args: far below a full forwarder contract
        assertLt(fwd.code.length, 160);
        assertEq(sink.sinkAddress(p), fwd);
    }
}
