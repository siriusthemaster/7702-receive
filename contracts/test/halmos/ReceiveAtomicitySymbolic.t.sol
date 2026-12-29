// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {StealthSweep7702} from "../../src/vendor/StealthSweep7702.sol";
import {PrivateReceive7702} from "../../src/PrivateReceive7702.sol";
import {StealthSweepCore} from "../../src/StealthSweepCore.sol";
import {ToggleToken} from "../mocks/ToggleToken.sol";

/// @title ReceiveAtomicitySymbolic
/// @notice D-114 Halmos proofs for 7702-receive authorization and sweep atomicity, run on the real
/// default-profile runtime code of PrivateReceive7702 (the main EOA delegate) and the vendored
/// StealthSweep7702 (the one-time stealth delegate). No harness subclass and no source copy.
/// @author Sirius (@siriusthemaster)
/// @dev Run: halmos --match-contract ReceiveAtomicitySymbolic
///
/// Model limits (see reports/claude-d/D-114.md):
/// - Halmos 0.3.3 does not execute EIP-7702 designators. Both delegates are etched as raw code at the
///   account address, so address(this) is the account as in production. The stealth delegate then rejects
///   every ECDSA signature (its EIP-8151 raw-code rule), so stealth proofs use the recovery branch, which in
///   production is the main account named as recovery. The ECDSA branch and the full drain path through
///   batchSweep (stealth holds a 0xef0100 designator) run in the real-7702 Foundry invariant suite
///   test/invariant/ReceiveAtomicityInvariant.t.sol.
/// - batchSweep drain items stop at the stealth designator in Halmos, so the drain proofs cover every
///   guard that runs before the stealth call. The permit and fee steps run end to end.
contract ReceiveAtomicitySymbolic is Test {
    StealthSweep7702 internal sweepImpl;
    PrivateReceive7702 internal recvImpl;
    ToggleToken internal t1;
    ToggleToken internal t2;

    /// Main EOA running PrivateReceive7702 (raw-code model).
    address internal constant A = address(0xA11CE);
    /// Stealth EOAs without code that authorize A through an allowance (the PermitItem path).
    address internal constant P1 = address(0xB0B1);
    address internal constant P2 = address(0xB0B2);
    /// Stealth EOA running StealthSweep7702 (raw-code model), recovery = A.
    address internal constant S = address(0x5EA1);
    /// Stealth EOA holding a real EIP-7702 designator to sweepImpl (drain guard proofs).
    address internal constant D = address(0xD00D);

    /// Sweep destination: an EOA without code, so an ETH send to it cannot fail for a model reason.
    address internal constant TO = address(0xCAFE);

    uint256 internal constant B1 = 1000e6;
    uint256 internal constant B2 = 500e6;
    uint256 internal constant ETH_BAL = 1 ether;

    function setUp() public {
        sweepImpl = new StealthSweep7702();
        recvImpl = new PrivateReceive7702(address(sweepImpl), address(0x6538));
        vm.etch(A, address(recvImpl).code);
        vm.etch(S, address(sweepImpl).code);
        vm.etch(D, abi.encodePacked(hex"ef0100", address(sweepImpl)));
        t1 = new ToggleToken();
        t2 = new ToggleToken();
        t1.mint(P1, B1);
        t2.mint(P2, B2);
        t1.mint(S, B1);
        t2.mint(S, B2);
        vm.deal(S, ETH_BAL);
        vm.prank(S);
        StealthSweep7702(payable(S)).setRecovery(A, 0, type(uint256).max, "");
    }

    function _r() internal pure returns (PrivateReceive7702) {
        return PrivateReceive7702(payable(A));
    }

    function _policyRaw() internal view returns (bytes32) {
        return vm.load(A, bytes32(uint256(keccak256("ephemeral.private.receive7702.policy")) - 1));
    }

    function _permit(address stealth, address token, uint256 value) internal pure returns (StealthSweepCore.PermitItem memory p) {
        p = StealthSweepCore.PermitItem({stealth: stealth, token: token, value: value, deadline: 0, v: 0, r: 0, s: 0});
    }

    // ---------------------------------------------------------------------------------------------------
    // Authorization
    // ---------------------------------------------------------------------------------------------------

    /// @notice Only the account itself can change its fee policy or run setup. Any other caller with any
    /// arguments reverts and leaves the policy slot unchanged.
    function check_policy_onlySelf(address caller, uint16 cap, address sponsor, bool viaSetup) public {
        vm.assume(caller != A);
        bytes32 before = _policyRaw();
        bytes memory data = viaSetup
            ? abi.encodeCall(PrivateReceive7702.setup, (hex"", cap, sponsor))
            : abi.encodeCall(PrivateReceive7702.setPolicy, (cap, sponsor));
        vm.prank(caller);
        (bool ok,) = A.call(data);
        assert(!ok);
        assert(_policyRaw() == before);
    }

    /// @notice An allowance authorization (what an ERC-2612 permit grants) is spent by the batch that uses
    /// it: after a successful batch, the same batch resubmitted by anyone reverts and moves nothing.
    /// A permit batch is accepted only from the account itself (PermitNeedsAccount), so the successful
    /// submission is the account self-call. Any other caller is refused before the pull and moves nothing.
    function check_batch_allowanceAuthorizationNotReusable(uint256 v, address caller1, address caller2) public {
        vm.assume(v != 0 && v <= B1);
        vm.assume(caller1 != address(0) && caller1 != A && caller2 != address(0));
        vm.prank(P1);
        t1.approve(A, v);
        StealthSweepCore.SweepItem[] memory drains = new StealthSweepCore.SweepItem[](0);
        StealthSweepCore.PermitItem[] memory permits = new StealthSweepCore.PermitItem[](1);
        permits[0] = _permit(P1, address(t1), v);
        StealthSweepCore.Fee memory fee = StealthSweepCore.Fee(address(t1), 0);

        vm.prank(caller1);
        (bool okForeign,) = A.call(abi.encodeCall(PrivateReceive7702.batchSweep, (drains, permits, fee)));
        assert(!okForeign);
        assert(t1.balanceOf(A) == 0);
        assert(t1.balanceOf(P1) == B1);
        assert(t1.allowance(P1, A) == v);

        vm.prank(A);
        (bool ok1,) = A.call(abi.encodeCall(PrivateReceive7702.batchSweep, (drains, permits, fee)));
        assert(ok1);
        assert(t1.balanceOf(A) == v);
        assert(t1.allowance(P1, A) == 0);

        vm.prank(caller2);
        (bool ok2,) = A.call(abi.encodeCall(PrivateReceive7702.batchSweep, (drains, permits, fee)));
        assert(!ok2);
        assert(t1.balanceOf(A) == v);
        assert(t1.balanceOf(P1) == B1 - v);
    }

    /// @notice A stealth sweep accepted once (recovery branch) cannot be accepted again by anyone: the nonce
    /// it named is spent, and the replay moves nothing.
    function check_stealth_sweepAuthorizationNotReusable(address replayer, bool sweepEth) public {
        vm.assume(replayer != address(0));
        address to = TO;
        uint256 n = StealthSweep7702(payable(S)).sweepNonce();
        StealthSweep7702.Sweep memory sw = _sweep(to, sweepEth, 0, address(0), n);
        vm.prank(A);
        (bool ok1,) = S.call(abi.encodeCall(StealthSweep7702.sweep, (sw, "")));
        assert(ok1);
        uint256 toT1 = t1.balanceOf(to);
        uint256 toEth = to.balance;
        vm.prank(replayer);
        (bool ok2,) = S.call(abi.encodeCall(StealthSweep7702.sweep, (sw, "")));
        assert(!ok2);
        assert(StealthSweep7702(payable(S)).sweepNonce() == n + 1);
        assert(t1.balanceOf(to) == toT1);
        assert(to.balance == toEth);
    }

    // ---------------------------------------------------------------------------------------------------
    // Sweep leaves nothing behind
    // ---------------------------------------------------------------------------------------------------

    function _sweep(address to, bool sweepEth, uint256 fee, address feeRecipient, uint256 nonce)
        internal
        view
        returns (StealthSweep7702.Sweep memory sw)
    {
        address[] memory t = new address[](2);
        t[0] = address(t1);
        t[1] = address(t2);
        sw = StealthSweep7702.Sweep({
            to: to,
            tokens: t,
            sweepEth: sweepEth,
            feeToken: address(t1),
            fee: fee,
            feeRecipient: feeRecipient,
            nonce: nonce,
            deadline: type(uint256).max
        });
    }

    /// @notice A stealth sweep that succeeds leaves 0 of every listed token on the stealth address, and 0 ETH
    /// when sweepEth is set, for every token mode that can succeed (normal, USDT style no return data) and
    /// any fee. A sweep that fails in any step (fee transfer, either token transfer) reverts as a whole:
    /// both token balances, the ETH balance and the nonce are unchanged.
    function check_stealth_successLeavesNothing_failureRevertsAll(
        address feeRecipient,
        uint256 fee,
        bool sweepEth,
        uint8 mode2
    ) public {
        address to = TO;
        vm.assume(feeRecipient != S && feeRecipient != D && feeRecipient != address(0));
        uint8 m = mode2 % 4;
        t2.setMode(m, address(0));
        uint256 n = StealthSweep7702(payable(S)).sweepNonce();
        StealthSweep7702.Sweep memory sw = _sweep(to, sweepEth, fee, feeRecipient, n);

        vm.prank(A);
        (bool ok,) = S.call(abi.encodeCall(StealthSweep7702.sweep, (sw, "")));

        bool mustFail = fee > B1 || m == 1 || m == 2;
        assert(ok == !mustFail);
        if (ok) {
            assert(t1.balanceOf(S) == 0);
            assert(t2.balanceOf(S) == 0);
            if (sweepEth) assert(S.balance == 0);
            else assert(S.balance == ETH_BAL);
            assert(StealthSweep7702(payable(S)).sweepNonce() == n + 1);
        } else {
            assert(t1.balanceOf(S) == B1);
            assert(t2.balanceOf(S) == B2);
            assert(S.balance == ETH_BAL);
            assert(StealthSweep7702(payable(S)).sweepNonce() == n);
        }
    }

    // ---------------------------------------------------------------------------------------------------
    // batchSweep atomicity
    // ---------------------------------------------------------------------------------------------------

    /// Symbolic inputs of check_batch_anyFailedStepRevertsAll (a struct keeps the stack shallow).
    struct Case {
        uint256 v1;
        uint256 v2;
        uint256 a1;
        uint256 a2;
        uint16 cap;
        address polSponsor;
        address caller;
        bool feeInT2;
        uint256 feeAmt;
        uint8 mode2;
    }

    uint256 internal c1Before;
    uint256 internal c2Before;

    /// @notice batchSweep over two pull steps and the fee step, with symbolic amounts, allowances, policy,
    /// submitter, fee token and fee, and symbolic failure modes on the second token (return false, revert,
    /// no return data, or fail only the final fee transfer). The call succeeds exactly when no step fails,
    /// and then moves exactly the authorized amounts. When any step fails, nothing moves at all: balances
    /// and allowances of both stealth addresses, the account and the submitter are unchanged.
    function check_batch_anyFailedStepRevertsAll(Case memory c) public {
        vm.assume(c.cap <= 2000);
        vm.assume(c.caller != A && c.caller != P1 && c.caller != P2 && c.caller != address(0));
        vm.assume(c.v1 <= B1 && c.v2 <= B2);
        c.mode2 = c.mode2 % 5;
        vm.prank(A);
        _r().setPolicy(c.cap, c.polSponsor);
        vm.prank(P1);
        t1.approve(A, c.a1);
        vm.prank(P2);
        t2.approve(A, c.a2);
        t2.setMode(c.mode2, A);

        bool anyFails = _modelFails(c);
        c1Before = t1.balanceOf(c.caller);
        c2Before = t2.balanceOf(c.caller);

        // Permit batches are account-only. A foreign submitter reverts and moves nothing,
        // including when every later step would have succeeded.
        vm.prank(c.caller);
        (bool okForeign,) = A.call(_batchCall(c));
        assert(!okForeign);
        _assertUnchanged(c);

        vm.prank(A);
        (bool ok,) = A.call(_batchCall(c));

        assert(ok == !anyFails);
        if (ok) _assertMoved(c);
        else _assertUnchanged(c);
    }

    function _batchCall(Case memory c) internal view returns (bytes memory) {
        StealthSweepCore.SweepItem[] memory drains = new StealthSweepCore.SweepItem[](0);
        StealthSweepCore.PermitItem[] memory permits = new StealthSweepCore.PermitItem[](2);
        permits[0] = _permit(P1, address(t1), c.v1);
        permits[1] = _permit(P2, address(t2), c.v2);
        StealthSweepCore.Fee memory fee = StealthSweepCore.Fee(c.feeInT2 ? address(t2) : address(t1), c.feeAmt);
        return abi.encodeCall(PrivateReceive7702.batchSweep, (drains, permits, fee));
    }

    /// Independent model of which step fails on the account self-call that is allowed to submit permits.
    /// The fee is paid to msg.sender, which is the account, so a non-zero policy sponsor other than the
    /// account rejects a non-zero fee.
    function _modelFails(Case memory c) internal pure returns (bool) {
        bool pull1Fails = c.v1 > c.a1;
        bool pull2Fails = c.mode2 == 1 || c.mode2 == 2 || c.v2 > c.a2;
        // ToggleToken transfers use existing allowances, so the fee basis for these items is zero.
        uint256 swept = 0;
        bool feeFails = c.feeAmt != 0
            && (
                (c.polSponsor != address(0) && c.polSponsor != A) || c.feeAmt > swept * c.cap / 10_000
                    || (c.feeInT2 && c.mode2 == 4)
            );
        return pull1Fails || pull2Fails || feeFails;
    }

    function _assertMoved(Case memory c) internal view {
        // Self-call: the fee is paid to the account, so the pulled amounts stay on the account
        // and the foreign address named in the case is not paid.
        assert(t1.balanceOf(P1) == B1 - c.v1);
        assert(t2.balanceOf(P2) == B2 - c.v2);
        assert(t1.balanceOf(A) == c.v1);
        assert(t2.balanceOf(A) == c.v2);
        assert(t1.balanceOf(c.caller) == c1Before);
        assert(t2.balanceOf(c.caller) == c2Before);
    }

    function _assertUnchanged(Case memory c) internal view {
        assert(t1.balanceOf(P1) == B1);
        assert(t2.balanceOf(P2) == B2);
        assert(t1.balanceOf(A) == 0);
        assert(t2.balanceOf(A) == 0);
        assert(t1.balanceOf(c.caller) == c1Before);
        assert(t2.balanceOf(c.caller) == c2Before);
        assert(t1.allowance(P1, A) == c.a1);
        assert(t2.allowance(P2, A) == c.a2);
    }

    /// @notice A drain item that fails a batchSweep guard (stealth not delegated to the sweep delegate,
    /// destination other than this account, or a stealth-level fee with no fee recipient) reverts the whole
    /// batch, including a permit pull in the same batch that would succeed on its own.
    function check_batch_drainGuardRevertsAll(
        bool delegated,
        address to,
        uint256 sfee,
        address sfeeRecipient,
        address caller,
        bytes memory sig
    ) public {
        vm.assume(caller != A && caller != address(0));
        address stealth = delegated ? D : P2;
        bool guardFails = !delegated || to != A || (sfee != 0 && sfeeRecipient == address(0));
        vm.assume(guardFails);
        vm.prank(P1);
        t1.approve(A, B1);

        StealthSweepCore.SweepItem[] memory drains = new StealthSweepCore.SweepItem[](1);
        drains[0] = StealthSweepCore.SweepItem({stealth: stealth, sweep: _sweep(to, true, sfee, sfeeRecipient, 0), sig: sig});
        StealthSweepCore.PermitItem[] memory permits = new StealthSweepCore.PermitItem[](1);
        permits[0] = _permit(P1, address(t1), B1);
        StealthSweepCore.Fee memory fee = StealthSweepCore.Fee(address(t1), 0);

        // Foreign permit submission is already rejected by PermitNeedsAccount. Submit as the account
        // so this check still reaches the drain guard.
        vm.prank(caller);
        (bool okForeign,) = A.call(abi.encodeCall(PrivateReceive7702.batchSweep, (drains, permits, fee)));
        assert(!okForeign);
        assert(t1.balanceOf(P1) == B1);
        assert(t1.balanceOf(A) == 0);
        assert(t1.allowance(P1, A) == B1);

        vm.prank(A);
        (bool ok,) = A.call(abi.encodeCall(PrivateReceive7702.batchSweep, (drains, permits, fee)));
        assert(!ok);
        assert(t1.balanceOf(P1) == B1);
        assert(t1.balanceOf(A) == 0);
        assert(t1.allowance(P1, A) == B1);
        assert(t2.balanceOf(P2) == B2);
    }
}
