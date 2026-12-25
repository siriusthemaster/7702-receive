// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {StealthSweep7702} from "../../src/vendor/StealthSweep7702.sol";
import {PinnedSweepEntry7702} from "../../src/PinnedSweepEntry7702.sol";
import {MockERC20Permit} from "../mocks/MockERC20Permit.sol";

/// @title OptionASymbolic
/// @notice D-108 Halmos symbolic proofs against the real Option A contracts: the vendored StealthSweep7702
/// delegate and PinnedSweepEntry7702. No harness subclass, no source copy: the runtime code under test is the
/// default-profile build of src/.
/// @author Sirius (@siriusthemaster)
/// @dev Run: halmos --match-contract OptionASymbolic
///
/// Model limits (see reports/claude-d/D-108.md):
/// - Halmos does not execute EIP-7702 designators. The delegate is etched as raw code at the stealth address,
///   so address(this) == stealth as in production, but EXTCODE* on the stealth address returns the full
///   runtime code instead of 0xef0100 || delegate. StealthSweep7702._validSig then rejects every signature
///   (its EIP-8151 raw-code rule), so these proofs cover the self-call and recovery branches and every
///   reject path exhaustively. The ECDSA branch is covered by (a) check_sweepDigestBindsEveryField below and
///   (b) the real-7702 Foundry invariant suite in test/invariant/OptionAInvariant.t.sol.
/// - For PinnedSweepEntry7702 the stealth address holds a real 23 byte designator, so every entry guard runs
///   on production-shaped state; the forwarded call then stops at the 0xef byte, which Halmos treats as
///   INVALID. Entry proofs therefore assert on the guard revert reasons.
contract OptionASymbolic is Test {
    StealthSweep7702 internal impl;
    MockERC20Permit internal token;
    PinnedSweepEntry7702 internal entry;

    /// Stealth EOA running the delegate code (raw-code model, see above).
    address internal constant S = address(0x5EA1);
    /// Stealth EOA holding a real EIP-7702 designator to `impl` (entry proofs).
    address internal constant D = address(0xD00D);

    uint256 internal constant TOKEN_BAL = 1000e6;
    uint256 internal constant ETH_BAL = 1 ether;

    function setUp() public {
        impl = new StealthSweep7702();
        vm.etch(S, address(impl).code);
        vm.etch(D, abi.encodePacked(hex"ef0100", address(impl)));
        token = new MockERC20Permit("Token", "TKN");
        token.mint(S, TOKEN_BAL);
        token.mint(D, TOKEN_BAL);
        vm.deal(S, ETH_BAL);
        vm.deal(D, ETH_BAL);
        entry = new PinnedSweepEntry7702(address(impl).codehash);
    }

    function _sw(
        address to,
        bool sweepEth,
        bool feeInEth,
        uint256 fee,
        address feeRecipient,
        uint256 nonce,
        uint256 deadline
    ) internal view returns (StealthSweep7702.Sweep memory sw) {
        address[] memory t = new address[](1);
        t[0] = address(token);
        sw = StealthSweep7702.Sweep({
            to: to,
            tokens: t,
            sweepEth: sweepEth,
            feeToken: feeInEth ? address(0) : address(token),
            fee: fee,
            feeRecipient: feeRecipient,
            nonce: nonce,
            deadline: deadline
        });
    }

    function _nonce() internal view returns (uint256) {
        return StealthSweep7702(payable(S)).sweepNonce();
    }

    // ---------------------------------------------------------------------------------------------------
    // StealthSweep7702: zero unauthorized drain
    // ---------------------------------------------------------------------------------------------------

    /// @notice Any caller that is neither the stealth account nor its named recovery, with any Sweep and any
    /// signature bytes, cannot move a single token or wei out of the stealth account and cannot burn its nonce.
    /// `rec` is a symbolic recovery set first by a self-call (rec == 0 means none named).
    function check_sweep_unauthorizedCallerCannotDrain(
        address caller,
        address rec,
        address to,
        bool sweepEth,
        bool feeInEth,
        uint256 fee,
        address feeRecipient,
        uint256 deadline,
        bytes memory sig
    ) public {
        vm.prank(S);
        StealthSweep7702(payable(S)).setRecovery(rec, 0, type(uint256).max, "");
        // No transaction or call can have msg.sender == address(0): no key controls it and no code runs there.
        vm.assume(caller != address(0));
        vm.assume(caller != S && caller != rec);

        uint256 n = _nonce();
        StealthSweep7702.Sweep memory sw = _sw(to, sweepEth, feeInEth, fee, feeRecipient, n, deadline);

        vm.prank(caller);
        (bool ok,) = S.call(abi.encodeCall(StealthSweep7702.sweep, (sw, sig)));

        assert(!ok);
        assert(token.balanceOf(S) == TOKEN_BAL);
        assert(S.balance == ETH_BAL);
        assert(_nonce() == n);
    }

    /// @notice Unauthorized setRecovery: no outside caller can name a recovery (which would hand it a
    /// signature-free sweep) or burn the nonce.
    function check_setRecovery_unauthorizedCallerCannotSet(
        address caller,
        address r,
        uint256 nonce,
        uint256 deadline,
        bytes memory sig
    ) public {
        vm.assume(caller != S);
        uint256 n = _nonce();
        vm.prank(caller);
        (bool ok,) = S.call(abi.encodeCall(StealthSweep7702.setRecovery, (r, nonce, deadline, sig)));
        assert(!ok);
        assert(StealthSweep7702(payable(S)).recovery() == address(0));
        assert(_nonce() == n);
    }

    /// @notice An authorized sweep (self-call or recovery) moves value only to `to` and to the fee payee,
    /// pays the payee the signed fee in the signed fee token, picks payee = feeRecipient (or the submitter
    /// when feeRecipient == 0) and bumps the nonce by exactly one. `other` is any third address.
    function check_sweep_authorizedPaysOnlyRecipientAndPayee(
        bool asRecovery,
        address rec,
        address to,
        bool sweepEth,
        bool feeInEth,
        uint256 fee,
        address feeRecipient,
        address other
    ) public {
        vm.assume(rec != address(0) && rec != S);
        vm.prank(S);
        StealthSweep7702(payable(S)).setRecovery(rec, 0, type(uint256).max, "");
        address caller = asRecovery ? rec : S;
        address payee = feeRecipient == address(0) ? caller : feeRecipient;
        vm.assume(other != S && other != to && other != payee);
        // D holds a 7702 designator, which Halmos cannot execute when it receives ETH (model limit only).
        vm.assume(to != D && payee != D);

        uint256 n = _nonce();
        uint256 otherTok = token.balanceOf(other);
        uint256 otherEth = other.balance;
        uint256 payeeTok = token.balanceOf(payee);
        uint256 payeeEth = payee.balance;
        StealthSweep7702.Sweep memory sw = _sw(to, sweepEth, feeInEth, fee, feeRecipient, n, type(uint256).max);

        vm.prank(caller);
        (bool ok,) = S.call(abi.encodeCall(StealthSweep7702.sweep, (sw, "")));

        if (ok) {
            assert(_nonce() == n + 1);
            // Third parties gain nothing.
            assert(token.balanceOf(other) == otherTok);
            assert(other.balance == otherEth);
            if (to != S && payee != S) {
                // Full token balance leaves the stealth account, ETH too when asked.
                assert(token.balanceOf(S) == 0);
                if (sweepEth) assert(S.balance == 0);
                if (payee != to) {
                    // The payee receives exactly the fee, in the fee token, nothing else.
                    if (feeInEth) {
                        assert(payee.balance == payeeEth + fee);
                        assert(token.balanceOf(payee) == payeeTok);
                    } else {
                        assert(token.balanceOf(payee) == payeeTok + fee);
                        assert(payee.balance == payeeEth);
                    }
                }
            }
        } else {
            assert(_nonce() == n);
            assert(token.balanceOf(S) == TOKEN_BAL);
            assert(S.balance == ETH_BAL);
        }
    }

    // ---------------------------------------------------------------------------------------------------
    // StealthSweep7702: nonce non-replay
    // ---------------------------------------------------------------------------------------------------

    /// @notice A Sweep whose nonce is not the current one is rejected for every caller, including the
    /// stealth account itself, and leaves balances and nonce unchanged.
    function check_sweep_wrongNonceAlwaysReverts(
        address caller,
        address to,
        bool sweepEth,
        bool feeInEth,
        uint256 fee,
        address feeRecipient,
        uint256 nonce,
        bytes memory sig
    ) public {
        uint256 n = _nonce();
        vm.assume(nonce != n);
        StealthSweep7702.Sweep memory sw = _sw(to, sweepEth, feeInEth, fee, feeRecipient, nonce, type(uint256).max);
        vm.prank(caller);
        (bool ok, bytes memory ret) = S.call(abi.encodeCall(StealthSweep7702.sweep, (sw, sig)));
        assert(!ok);
        assert(ret.length == 4 && bytes4(ret) == StealthSweep7702.BadNonce.selector);
        assert(token.balanceOf(S) == TOKEN_BAL);
        assert(S.balance == ETH_BAL);
        assert(_nonce() == n);
    }

    /// @notice The same accepted Sweep cannot be executed twice: the second submission reverts BadNonce
    /// whoever submits it.
    function check_sweep_acceptedSweepCannotReplay(
        address to,
        bool sweepEth,
        bool feeInEth,
        uint256 fee,
        address feeRecipient,
        address replayer,
        bytes memory sig
    ) public {
        vm.assume(to != D && feeRecipient != D); // model limit, see check_sweep_authorizedPaysOnlyRecipientAndPayee
        uint256 n = _nonce();
        StealthSweep7702.Sweep memory sw = _sw(to, sweepEth, feeInEth, fee, feeRecipient, n, type(uint256).max);
        vm.prank(S);
        (bool ok,) = S.call(abi.encodeCall(StealthSweep7702.sweep, (sw, "")));
        vm.assume(ok);
        assert(_nonce() == n + 1);

        vm.prank(replayer);
        (bool ok2, bytes memory ret) = S.call(abi.encodeCall(StealthSweep7702.sweep, (sw, sig)));
        assert(!ok2);
        assert(ret.length == 4 && bytes4(ret) == StealthSweep7702.BadNonce.selector);
        assert(_nonce() == n + 1);
    }

    /// @notice A signed Sweep fixes every field: two Sweeps (one token list) with the same EIP-712 digest on
    /// the real contract are equal field by field. With ECDSA unforgeable this is what stops a sponsor from
    /// changing the recipient, fee, fee token, payee, nonce or deadline of a signature it relays.
    function check_sweepDigestBindsEveryField(
        StealthSweep7702.Sweep memory a,
        address to2,
        bool eth2,
        address feeToken2,
        uint256 fee2,
        address fr2,
        uint256 nonce2,
        uint256 dl2
    ) public view {
        // `a` is fully symbolic except its token list, which is fixed to one entry so both lists are equal.
        address[] memory t = new address[](1);
        t[0] = address(token);
        a.tokens = t;
        StealthSweep7702.Sweep memory b = StealthSweep7702.Sweep(to2, t, eth2, feeToken2, fee2, fr2, nonce2, dl2);
        if (StealthSweep7702(payable(S)).sweepDigest(a) == StealthSweep7702(payable(S)).sweepDigest(b)) {
            assert(a.to == to2);
            assert(a.sweepEth == eth2);
            assert(a.feeToken == feeToken2);
            assert(a.fee == fee2);
            assert(a.feeRecipient == fr2);
            assert(a.nonce == nonce2);
            assert(a.deadline == dl2);
        }
    }

    // ---------------------------------------------------------------------------------------------------
    // PinnedSweepEntry7702: delegate code hash pin, fee to sponsor only
    // ---------------------------------------------------------------------------------------------------

    /// @notice delegateOf decodes exactly the 0xef0100 || address designator and nothing else.
    function check_entry_delegateOfDecodesDesignator(address d, bytes3 prefix) public {
        address x = address(0xC0DE);
        vm.etch(x, abi.encodePacked(prefix, d));
        address got = entry.delegateOf(x);
        if (prefix == bytes3(0xef0100)) assert(got == d);
        else assert(got == address(0));
    }

    /// @notice An account without a designator (no code, or full raw code) can never be swept through the
    /// entry, whatever the caller and Sweep.
    function check_entry_undelegatedAlwaysReverts(
        bool rawCode,
        address caller,
        address to,
        uint256 fee,
        address feeRecipient,
        uint256 nonce,
        bytes memory sig
    ) public {
        address target = rawCode ? S : address(0xE0A);
        StealthSweep7702.Sweep memory sw = _sw(to, true, false, fee, feeRecipient, nonce, type(uint256).max);
        uint256 tb = token.balanceOf(target);
        uint256 eb = target.balance;
        vm.prank(caller);
        (bool ok, bytes memory ret) =
            address(entry).call(abi.encodeCall(PinnedSweepEntry7702.sweep, (target, sw, sig)));
        assert(!ok);
        assert(keccak256(ret) == keccak256(abi.encodeWithSelector(PinnedSweepEntry7702.NotDelegated.selector, target)));
        assert(token.balanceOf(target) == tb);
        assert(target.balance == eb);
    }

    /// @notice For any pinned hash that is not the code hash of the designated delegate, the entry reverts
    /// DelegateCodeHashMismatch before it calls the stealth account, for every caller and Sweep.
    function check_entry_codehashPinEnforced(
        bytes32 pin,
        address caller,
        address to,
        uint256 fee,
        address feeRecipient,
        uint256 nonce,
        bytes memory sig
    ) public {
        bytes32 h = address(impl).codehash;
        vm.assume(pin != h);
        PinnedSweepEntry7702 e = new PinnedSweepEntry7702(pin);
        StealthSweep7702.Sweep memory sw = _sw(to, true, false, fee, feeRecipient, nonce, type(uint256).max);
        vm.prank(caller);
        (bool ok, bytes memory ret) = address(e).call(abi.encodeCall(PinnedSweepEntry7702.sweep, (D, sw, sig)));
        assert(!ok);
        assert(
            keccak256(ret)
                == keccak256(abi.encodeWithSelector(PinnedSweepEntry7702.DelegateCodeHashMismatch.selector, address(impl), h))
        );
        assert(token.balanceOf(D) == TOKEN_BAL);
        assert(D.balance == ETH_BAL);
    }

    /// @notice A delegate whose code differs from the reviewed build fails the pin: the real code with one
    /// byte flipped at the first opcode, the middle and the last metadata byte. The flips are concrete because
    /// Halmos models keccak256 of symbolic input as an uninterpreted function and cannot rule out a collision.
    function check_entry_mutatedDelegateCodeFailsPin(address caller, bytes memory sig) public {
        bytes memory orig = address(impl).code;
        uint256[3] memory pos = [uint256(0), orig.length / 2, orig.length - 1];
        for (uint256 k; k < 3; ++k) {
            bytes memory code = address(impl).code;
            code[pos[k]] = code[pos[k]] ^ 0x01;
            address fake = address(uint160(0xFA40 + k));
            vm.etch(fake, code);
            address st = address(uint160(0xD0E0 + k));
            vm.etch(st, abi.encodePacked(hex"ef0100", fake));
            StealthSweep7702.Sweep memory sw = _sw(caller, true, false, 0, address(0), 0, type(uint256).max);
            vm.prank(caller);
            (bool ok, bytes memory ret) =
                address(entry).call(abi.encodeCall(PinnedSweepEntry7702.sweep, (st, sw, sig)));
            assert(!ok);
            assert(ret.length >= 4 && bytes4(ret) == PinnedSweepEntry7702.DelegateCodeHashMismatch.selector);
        }
        assert(entry.DELEGATE_CODEHASH() == address(impl).codehash);
    }

    /// @notice Fee to sponsor only: with the pin matching and a real designator in place, any Sweep with a
    /// non-zero fee whose feeRecipient is not the submitting sponsor reverts FeeNotToSponsor before any value
    /// moves, for every caller, recipient, fee token, nonce and signature. (Paths that pass the guard reach
    /// the designator, which Halmos cannot execute; the invariant suite covers them with real 7702.)
    function check_entry_feeOnlyToSubmittingSponsor(
        address caller,
        address to,
        bool feeInEth,
        uint256 fee,
        address feeRecipient,
        uint256 nonce,
        bytes memory sig
    ) public {
        vm.assume(fee != 0 && feeRecipient != caller);
        StealthSweep7702.Sweep memory sw = _sw(to, true, feeInEth, fee, feeRecipient, nonce, type(uint256).max);
        vm.prank(caller);
        (bool ok, bytes memory ret) = address(entry).call(abi.encodeCall(PinnedSweepEntry7702.sweep, (D, sw, sig)));
        assert(!ok);
        assert(
            keccak256(ret)
                == keccak256(abi.encodeWithSelector(PinnedSweepEntry7702.FeeNotToSponsor.selector, feeRecipient, caller))
        );
        assert(token.balanceOf(D) == TOKEN_BAL);
        assert(D.balance == ETH_BAL);
    }

    /// @notice Delegate code hash immutability: no call to the entry, from any caller, with any selector
    /// and two words of arguments, changes the pinned hash, the entry's own code or the delegate's code.
    /// sweep (dynamic calldata) is excluded here because Halmos cannot decode a symbolic ABI offset; its
    /// paths are covered by the codehash, undelegated and fee proofs above, and test/OptionABytecode.t.sol
    /// shows the entry runtime has no SSTORE, SELFDESTRUCT, DELEGATECALL or CALLCODE at all.
    function check_entry_pinAndCodeImmutable(address caller, bytes4 sel, bytes32 x, bytes32 y) public {
        vm.assume(sel != PinnedSweepEntry7702.sweep.selector);
        bytes32 pinBefore = entry.DELEGATE_CODEHASH();
        bytes32 codeBefore = address(entry).codehash;
        bytes32 implBefore = address(impl).codehash;
        vm.prank(caller);
        (bool ok,) = address(entry).call(abi.encodePacked(sel, x, y));
        ok;
        assert(entry.DELEGATE_CODEHASH() == pinBefore);
        assert(address(entry).codehash == codeBefore);
        assert(address(impl).codehash == implBefore);
    }

    /// @notice The delegate cannot change the code of the account it runs in: any call with a static-argument
    /// selector leaves the stealth account's code unchanged. Dynamic-argument entry points are excluded for
    /// the Halmos decoding reason above and are covered by the bytecode scan (no SELFDESTRUCT, DELEGATECALL
    /// or CALLCODE in the runtime) and by the sweep proofs.
    function check_delegate_codeImmutableUnderAnyCall(address caller, bytes4 sel, bytes32 x, bytes32 y) public {
        vm.assume(sel != StealthSweep7702.sweep.selector);
        vm.assume(sel != StealthSweep7702.setRecovery.selector);
        vm.assume(sel != StealthSweep7702.sweepDigest.selector);
        vm.assume(sel != StealthSweep7702.onERC721Received.selector);
        vm.assume(sel != StealthSweep7702.onERC1155Received.selector);
        bytes32 before = S.codehash;
        uint256 n = _nonce();
        vm.prank(caller);
        (bool ok,) = S.call(abi.encodePacked(sel, x, y));
        ok;
        assert(S.codehash == before);
        assert(_nonce() == n);
        assert(token.balanceOf(S) == TOKEN_BAL);
    }
}
