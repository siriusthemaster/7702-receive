// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "./Base.t.sol";
import {LeanSphincsOwner7702, LeanSphincsOwner7702Base, LeanSphincsOwner7702Legacy144} from "../src/LeanSphincsOwner7702.sol";
import {
    MockLeanSphincsVerifier,
    AcceptAllLeanSphincsVerifier,
    MalformedLeanSphincsVerifier
} from "./mocks/MockLeanSphincsVerifier.sol";

/// leanSPHINCS owner variant: the one-time stealth EOA hands spending over to a leanSPHINCS key, checked by a
/// verifier pinned by EXTCODEHASH (in-place replacement at the same address must stop every PQ call).
contract LeanSphincsOwner7702Test is Base {
    MockLeanSphincsVerifier verifier;
    LeanSphincsOwner7702 impl;
    address dest = makeAddr("pq-destination");
    // 160-bit set: 20-byte PK.seed || 20-byte PK.root.
    bytes pqPk = abi.encodePacked(bytes20(keccak256("seed")), bytes20(keccak256("root")));
    bytes otherPk = abi.encodePacked(bytes20(keccak256("seed2")), bytes20(keccak256("root2")));

    function setUp() public {
        _baseSetUp();
        verifier = new MockLeanSphincsVerifier(40, 6772);
        impl = new LeanSphincsOwner7702(address(verifier), address(verifier).codehash);
    }

    // ---------------------------------------------------------------- helpers

    function _pqSig(bytes memory pk, bytes32 digest) internal pure returns (bytes memory sig) {
        sig = new bytes(6772);
        bytes32 tag = keccak256(abi.encodePacked("mock-leansphincs", pk, digest));
        assembly { mstore(add(sig, 32), tag) }
    }

    function _ecdsa(uint256 pk, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, d);
        return abi.encodePacked(r, s, v);
    }

    /// Funded stealth EOA delegated to the owner variant, PQ owner set by its ECDSA key (nonce 0).
    function _account(uint256 i) internal returns (uint256 pk, LeanSphincsOwner7702 a) {
        pk = _stealthPk(i);
        address s = vm.addr(pk);
        usdc.mint(s, 40e6);
        vm.deal(s, 0.3 ether);
        vm.signAndAttachDelegation(address(impl), pk);
        a = LeanSphincsOwner7702(payable(s));
        uint256 dl = block.timestamp + 1 hours;
        vm.prank(sponsor);
        a.setPqOwner(keccak256(pqPk), 0, dl, _ecdsa(pk, a.setOwnerDigest(keccak256(pqPk), 0, dl)));
    }

    function _sweep(LeanSphincsOwner7702 a) internal view returns (LeanSphincsOwner7702Base.PqSweep memory s) {
        s = LeanSphincsOwner7702Base.PqSweep({to: dest, tokens: _tokens1(), sweepEth: true, nonce: a.nonce(), deadline: block.timestamp + 1 hours});
    }

    // ---------------------------------------------------------------- happy path

    function test_pqOwner_setOnceByEcdsa_thenPqSweepMovesEverything() public {
        (, LeanSphincsOwner7702 a) = _account(1);
        assertEq(a.pqOwner(), keccak256(pqPk), "claim key = keccak256(pk), full 32 bytes");
        assertEq(a.nonce(), 1);
        assertTrue(a.verifierPinned());

        LeanSphincsOwner7702Base.PqSweep memory s = _sweep(a);
        vm.prank(sponsor); // anyone may submit
        a.pqSweep(s, pqPk, _pqSig(pqPk, a.sweepDigest(s)));
        assertEq(usdc.balanceOf(dest), 40e6);
        assertEq(dest.balance, 0.3 ether);
        assertEq(usdc.balanceOf(address(a)), 0);
        assertEq(a.nonce(), 2);
    }

    function test_ecdsa_cannotReplaceOwnerOnceSet() public {
        (uint256 pk, LeanSphincsOwner7702 a) = _account(2);
        uint256 dl = block.timestamp + 1 hours;
        bytes32 evil = keccak256(otherPk);
        bytes memory sig = _ecdsa(pk, a.setOwnerDigest(evil, 1, dl));
        vm.expectRevert(LeanSphincsOwner7702Base.OwnerAlreadySet.selector);
        a.setPqOwner(evil, 1, dl, sig);
    }

    function test_rotate_signedByCurrentOwner() public {
        (, LeanSphincsOwner7702 a) = _account(3);
        uint256 dl = block.timestamp + 1 hours;
        bytes32 next = keccak256(otherPk);
        a.rotatePqOwner(next, 1, dl, pqPk, _pqSig(pqPk, a.rotateDigest(next, 1, dl)));
        assertEq(a.pqOwner(), next);

        // The old key no longer sweeps; the new one does.
        LeanSphincsOwner7702Base.PqSweep memory s = _sweep(a);
        bytes32 d = a.sweepDigest(s);
        vm.expectRevert(LeanSphincsOwner7702Base.WrongOwnerKey.selector);
        a.pqSweep(s, pqPk, _pqSig(pqPk, d));
        a.pqSweep(s, otherPk, _pqSig(otherPk, d));
        assertEq(usdc.balanceOf(dest), 40e6);
    }

    // ---------------------------------------------------------------- verifier pin

    /// Same address, different code (0x81a3 on 11 Dec): every PQ call stops, funds stay.
    function test_verifierReplacedInPlace_revertsAndFundsStay() public {
        (, LeanSphincsOwner7702 a) = _account(4);
        LeanSphincsOwner7702Base.PqSweep memory s = _sweep(a);
        bytes memory sig = _pqSig(pqPk, a.sweepDigest(s));
        bytes32 pinned = address(verifier).codehash;

        vm.etch(address(verifier), address(new AcceptAllLeanSphincsVerifier()).code);
        assertFalse(a.verifierPinned());
        vm.expectRevert(abi.encodeWithSelector(LeanSphincsOwner7702Base.VerifierCodeHashMismatch.selector, address(verifier).codehash, pinned));
        a.pqSweep(s, pqPk, sig);
        assertEq(usdc.balanceOf(address(a)), 40e6);
        assertEq(a.nonce(), 1, "nonce not consumed by a reverted call");
    }

    /// An accept-all verifier at the pinned address would have let a garbage signature through: the pin is what stops it.
    function test_acceptAllVerifier_blockedOnlyByThePin() public {
        (, LeanSphincsOwner7702 a) = _account(5);
        LeanSphincsOwner7702Base.PqSweep memory s = _sweep(a);
        bytes memory garbage = new bytes(6772);
        vm.etch(address(verifier), address(new AcceptAllLeanSphincsVerifier()).code);
        vm.expectPartialRevert(LeanSphincsOwner7702Base.VerifierCodeHashMismatch.selector);
        a.pqSweep(s, pqPk, garbage);
    }

    function test_verifierCodeRemoved_reverts() public {
        (, LeanSphincsOwner7702 a) = _account(6);
        LeanSphincsOwner7702Base.PqSweep memory s = _sweep(a);
        bytes memory sig = _pqSig(pqPk, a.sweepDigest(s));
        vm.etch(address(verifier), "");
        vm.expectPartialRevert(LeanSphincsOwner7702Base.VerifierCodeHashMismatch.selector);
        a.pqSweep(s, pqPk, sig);
    }

    function test_constructor_refusesUnpinnableVerifier() public {
        vm.expectRevert(LeanSphincsOwner7702Base.BadVerifierPin.selector);
        new LeanSphincsOwner7702(address(verifier), bytes32(0));
        vm.expectRevert(LeanSphincsOwner7702Base.BadVerifierPin.selector);
        new LeanSphincsOwner7702(address(0x81a3), keccak256("")); // a precompile has no code to pin
        vm.expectRevert(LeanSphincsOwner7702Base.BadVerifierPin.selector);
        new LeanSphincsOwner7702(address(0), address(verifier).codehash);
    }

    function test_pinIsPartOfDelegateCodeHash() public {
        LeanSphincsOwner7702 other = new LeanSphincsOwner7702(address(verifier), keccak256("another verifier build"));
        assertTrue(address(other).codehash != address(impl).codehash, "a different verifier pin is a different delegate code hash");
    }

    // ---------------------------------------------------------------- refusals

    function test_badPqSignature_reverts() public {
        (, LeanSphincsOwner7702 a) = _account(7);
        LeanSphincsOwner7702Base.PqSweep memory s = _sweep(a);
        bytes memory sig = _pqSig(pqPk, keccak256("other digest"));
        vm.expectRevert(LeanSphincsOwner7702Base.BadPqSignature.selector);
        a.pqSweep(s, pqPk, sig);
    }

    function test_malformedVerifierOutput_reverts() public {
        MalformedLeanSphincsVerifier m = new MalformedLeanSphincsVerifier();
        LeanSphincsOwner7702 impl2 = new LeanSphincsOwner7702(address(m), address(m).codehash);
        uint256 pk = _stealthPk(8);
        address s = vm.addr(pk);
        usdc.mint(s, 1e6);
        vm.signAndAttachDelegation(address(impl2), pk);
        LeanSphincsOwner7702 a = LeanSphincsOwner7702(payable(s));
        uint256 dl = block.timestamp + 1 hours;
        a.setPqOwner(keccak256(pqPk), 0, dl, _ecdsa(pk, a.setOwnerDigest(keccak256(pqPk), 0, dl)));
        LeanSphincsOwner7702Base.PqSweep memory sw = _sweep(a);
        bytes memory sig = _pqSig(pqPk, a.sweepDigest(sw));
        vm.expectRevert(LeanSphincsOwner7702Base.BadPqSignature.selector);
        a.pqSweep(sw, pqPk, sig);
    }

    function test_lengthsAreExact() public {
        (, LeanSphincsOwner7702 a) = _account(9);
        LeanSphincsOwner7702Base.PqSweep memory s = _sweep(a);
        bytes32 d = a.sweepDigest(s);
        bytes memory pk32 = abi.encodePacked(keccak256("old 32-byte leanSPHINCS key"));
        vm.expectRevert(LeanSphincsOwner7702Base.BadLength.selector);
        a.pqSweep(s, pk32, _pqSig(pqPk, d));
        bytes memory pk36 = abi.encodePacked(bytes18(keccak256("seed")), bytes18(keccak256("root")));
        vm.expectRevert(LeanSphincsOwner7702Base.BadLength.selector);
        a.pqSweep(s, pk36, _pqSig(pqPk, d));
        vm.expectRevert(LeanSphincsOwner7702Base.BadLength.selector);
        a.pqSweep(s, pqPk, new bytes(5646));
        bytes memory longSig = abi.encodePacked(_pqSig(pqPk, d), hex"00");
        vm.expectRevert(LeanSphincsOwner7702Base.BadLength.selector);
        a.pqSweep(s, pqPk, longSig);
    }

    function test_replay_andExpiry() public {
        (, LeanSphincsOwner7702 a) = _account(10);
        LeanSphincsOwner7702Base.PqSweep memory s = _sweep(a);
        bytes memory sig = _pqSig(pqPk, a.sweepDigest(s));
        a.pqSweep(s, pqPk, sig);
        vm.expectRevert(LeanSphincsOwner7702Base.BadNonce.selector);
        a.pqSweep(s, pqPk, sig);

        LeanSphincsOwner7702Base.PqSweep memory late = _sweep(a);
        late.deadline = block.timestamp - 1;
        bytes memory lateSig = _pqSig(pqPk, a.sweepDigest(late));
        vm.expectRevert(LeanSphincsOwner7702Base.Expired.selector);
        a.pqSweep(late, pqPk, lateSig);
    }

    function test_noOwner_noPqPath() public {
        uint256 pk = _stealthPk(11);
        vm.signAndAttachDelegation(address(impl), pk);
        LeanSphincsOwner7702 a = LeanSphincsOwner7702(payable(vm.addr(pk)));
        LeanSphincsOwner7702Base.PqSweep memory s = _sweep(a);
        bytes memory sig = _pqSig(pqPk, a.sweepDigest(s));
        vm.expectRevert(LeanSphincsOwner7702Base.NoOwner.selector);
        a.pqSweep(s, pqPk, sig);
    }

    function test_setOwner_wrongEcdsaSigner_reverts() public {
        uint256 pk = _stealthPk(12);
        vm.signAndAttachDelegation(address(impl), pk);
        LeanSphincsOwner7702 a = LeanSphincsOwner7702(payable(vm.addr(pk)));
        uint256 dl = block.timestamp + 1 hours;
        bytes memory sig = _ecdsa(_stealthPk(13), a.setOwnerDigest(keccak256(pqPk), 0, dl));
        vm.expectRevert(LeanSphincsOwner7702Base.BadSignature.selector);
        a.setPqOwner(keccak256(pqPk), 0, dl, sig);
        vm.expectRevert(LeanSphincsOwner7702Base.ZeroClaimKey.selector);
        a.setPqOwner(bytes32(0), 0, dl, sig);
    }

    // ---------------------------------------------------------------- parameter sets

    function test_defaultIs160BitSet() public view {
        assertEq(impl.PK_LENGTH(), 40);
        assertEq(impl.SIG_LENGTH(), 6772);
        assertEq(impl.INPUT_LENGTH(), 64 + 40 + 6772);
        assertEq(impl.PARAM_SET(), keccak256("leanSPHINCS:160-v1"));
    }

    function test_legacy144_isExplicitOptIn_withItsOwnLengthsAndCodeHash() public {
        MockLeanSphincsVerifier v144 = new MockLeanSphincsVerifier(36, 5646);
        LeanSphincsOwner7702Legacy144 legacy = new LeanSphincsOwner7702Legacy144(address(v144), address(v144).codehash);
        assertEq(legacy.PK_LENGTH(), 36);
        assertEq(legacy.SIG_LENGTH(), 5646);
        assertEq(legacy.PARAM_SET(), keccak256("leanSPHINCS:144-eip8141-pr12912"));
        assertTrue(legacy.PARAM_SET() != impl.PARAM_SET());
        LeanSphincsOwner7702 same = new LeanSphincsOwner7702(address(v144), address(v144).codehash);
        assertTrue(address(legacy).codehash != address(same).codehash, "parameter set is part of the delegate code hash");
    }

    function test_legacy144_sweepWorks_and160KeyRejected() public {
        MockLeanSphincsVerifier v144 = new MockLeanSphincsVerifier(36, 5646);
        LeanSphincsOwner7702Legacy144 legacy = new LeanSphincsOwner7702Legacy144(address(v144), address(v144).codehash);
        bytes memory pk36 = abi.encodePacked(bytes18(keccak256("seed")), bytes18(keccak256("root")));
        uint256 pk = _stealthPk(14);
        address s = vm.addr(pk);
        usdc.mint(s, 5e6);
        vm.signAndAttachDelegation(address(legacy), pk);
        LeanSphincsOwner7702Base a = LeanSphincsOwner7702Base(payable(s));
        uint256 dl = block.timestamp + 1 hours;
        a.setPqOwner(keccak256(pk36), 0, dl, _ecdsa(pk, a.setOwnerDigest(keccak256(pk36), 0, dl)));
        LeanSphincsOwner7702Base.PqSweep memory sw =
            LeanSphincsOwner7702Base.PqSweep({to: dest, tokens: _tokens1(), sweepEth: false, nonce: 1, deadline: dl});
        bytes32 d = a.sweepDigest(sw);
        vm.expectRevert(LeanSphincsOwner7702Base.BadLength.selector);
        a.pqSweep(sw, pqPk, _pqSig(pqPk, d)); // 160-bit key and signature on the 144 delegate
        bytes memory sig144 = new bytes(5646);
        bytes32 tag = keccak256(abi.encodePacked("mock-leansphincs", pk36, d));
        assembly { mstore(add(sig144, 32), tag) }
        a.pqSweep(sw, pk36, sig144);
        assertEq(usdc.balanceOf(dest), 5e6);
    }

    function test_ownerSlots_differBetweenParameterSets() public pure {
        assertTrue(
            bytes32(uint256(keccak256("ephemeral.leansphincs7702.owner.160")) - 1)
                != bytes32(uint256(keccak256("ephemeral.leansphincs7702.owner")) - 1)
        );
    }

    /// Storage namespace does not collide with StealthSweep7702's slots (an account may be re-delegated).
    function test_storageSlots_distinctFromStealthSweep7702() public pure {
        bytes32 o = bytes32(uint256(keccak256("ephemeral.leansphincs7702.owner.160")) - 1);
        bytes32 n = bytes32(uint256(keccak256("ephemeral.leansphincs7702.nonce")) - 1);
        assertTrue(o != bytes32(uint256(keccak256("ephemeral.stealth.sweep7702.nonce")) - 1));
        assertTrue(o != bytes32(uint256(keccak256("ephemeral.stealth.sweep7702.recovery")) - 1));
        assertTrue(n != bytes32(uint256(keccak256("ephemeral.stealth.sweep7702.nonce")) - 1));
    }

    function test_med03_ecdsaRejectedWhenCodeNot7702() public {
        uint256 pk = _stealthPk(99);
        address s = vm.addr(pk);
        // Etch full contract bytecode onto s (non-7702 code, simulating a retired/non-0xef0100 account).
        vm.etch(s, address(impl).code);
        LeanSphincsOwner7702 a = LeanSphincsOwner7702(payable(s));
        uint256 dl = block.timestamp + 1 hours;
        bytes memory sig = _ecdsa(pk, a.setOwnerDigest(keccak256(pqPk), 0, dl));
        vm.prank(sponsor);
        vm.expectRevert(LeanSphincsOwner7702Base.BadSignature.selector);
        a.setPqOwner(keccak256(pqPk), 0, dl, sig);
        assertEq(a.pqOwner(), bytes32(0));
    }
}
