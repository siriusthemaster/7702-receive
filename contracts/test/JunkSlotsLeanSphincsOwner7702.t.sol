// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "./Base.t.sol";
import {LeanSphincsOwner7702, LeanSphincsOwner7702Base, LeanSphincsOwner7702Legacy144} from "../src/LeanSphincsOwner7702.sol";
import {MockLeanSphincsVerifier} from "./mocks/MockLeanSphincsVerifier.sol";

/// @dev An earlier 7702 delegate with plain Solidity storage (slots 0..3 and a mapping at slot 4).
contract LowSlotDelegatePq {
    address public owner;
    uint256 public nonce;
    uint16 public feeBps;
    address public guardian;
    mapping(address => uint256) public allowance;

    function dirty() external {
        owner = address(0xdead);
        nonce = type(uint256).max;
        feeBps = type(uint16).max;
        guardian = address(0xbeef);
        allowance[msg.sender] = type(uint256).max;
    }
}

/// LeanSphincsOwner7702 keeps its PQ owner at keccak256("ephemeral.leansphincs7702.owner.160") - 1 (Legacy144:
/// "ephemeral.leansphincs7702.owner" - 1) and its nonce at keccak256("ephemeral.leansphincs7702.nonce") - 1, never
/// in sequential storage. JunkSlots7702.t.sol covers the other delegates; these tests cover this one: junk left by
/// an earlier delegation in low slots changes nothing, and the delegate never writes low slots. They also show the
/// one slot that junk can reach, the namespaced owner slot itself, and why a wallet reads pqOwner() == 0 before it
/// signs setPqOwner.
contract JunkSlotsLeanSphincsOwner7702Test is Base {
    bytes32 constant OWNER_SLOT_160 = bytes32(uint256(keccak256("ephemeral.leansphincs7702.owner.160")) - 1);
    bytes32 constant OWNER_SLOT_144 = bytes32(uint256(keccak256("ephemeral.leansphincs7702.owner")) - 1);
    bytes32 constant NONCE_SLOT = bytes32(uint256(keccak256("ephemeral.leansphincs7702.nonce")) - 1);

    uint256 constant LOW = 64;
    bytes32 constant JUNK = bytes32(type(uint256).max);

    MockLeanSphincsVerifier verifier;
    LeanSphincsOwner7702 impl;
    LeanSphincsOwner7702Legacy144 impl144;
    LowSlotDelegatePq prev;
    address dest = makeAddr("pq-destination");
    bytes pqPk = abi.encodePacked(bytes20(keccak256("seed")), bytes20(keccak256("root")));

    function setUp() public {
        _baseSetUp();
        verifier = new MockLeanSphincsVerifier(40, 6772);
        impl = new LeanSphincsOwner7702(address(verifier), address(verifier).codehash);
        impl144 = new LeanSphincsOwner7702Legacy144(address(verifier), address(verifier).codehash);
        prev = new LowSlotDelegatePq();
    }

    function _pqSig(bytes memory pk, bytes32 digest) internal pure returns (bytes memory sig) {
        sig = new bytes(6772);
        bytes32 tag = keccak256(abi.encodePacked("mock-leansphincs", pk, digest));
        assembly { mstore(add(sig, 32), tag) }
    }

    function _ecdsa(uint256 pk, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, d);
        return abi.encodePacked(r, s, v);
    }

    /// @dev Earlier delegation writes its slots, then slots 0..LOW-1 are filled with all-ones (worst case).
    function _dirty(uint256 pk) internal returns (address a) {
        a = vm.addr(pk);
        vm.signAndAttachDelegation(address(prev), pk);
        vm.prank(a);
        LowSlotDelegatePq(a).dirty();
        for (uint256 i; i < LOW; ++i) vm.store(a, bytes32(i), JUNK);
        usdc.mint(a, 40e6);
        vm.deal(a, 0.3 ether);
    }

    function _assertLowSlotsUntouched(address a) internal view {
        for (uint256 i; i < LOW; ++i) assertEq(vm.load(a, bytes32(i)), JUNK, "low slot written by LeanSphincsOwner7702");
    }

    function _setOwner(uint256 pk, LeanSphincsOwner7702Base a) internal {
        uint256 dl = block.timestamp + 1 hours;
        vm.prank(sponsor);
        a.setPqOwner(keccak256(pqPk), a.nonce(), dl, _ecdsa(pk, a.setOwnerDigest(keccak256(pqPk), a.nonce(), dl)));
    }

    function _sweepAll(LeanSphincsOwner7702Base a) internal {
        LeanSphincsOwner7702Base.PqSweep memory s = LeanSphincsOwner7702Base.PqSweep({
            to: dest, tokens: _tokens1(), sweepEth: true, nonce: a.nonce(), deadline: block.timestamp + 1 hours
        });
        vm.prank(sponsor);
        a.pqSweep(s, pqPk, _pqSig(pqPk, a.sweepDigest(s)));
    }

    function test_junkInLowSlots_ownerAndNonceReadZero_thenSameResultAsClean() public {
        uint256 pk = _stealthPk(101);
        address s = _dirty(pk);
        vm.signAndAttachDelegation(address(impl), pk);
        LeanSphincsOwner7702 a = LeanSphincsOwner7702(payable(s));
        assertEq(a.pqOwner(), bytes32(0), "junk read as PQ owner");
        assertEq(a.nonce(), 0, "junk read as nonce");

        _setOwner(pk, a);
        assertEq(a.pqOwner(), keccak256(pqPk));
        assertEq(a.nonce(), 1);
        _sweepAll(a);
        // Same numbers as LeanSphincsOwner7702Test.test_pqOwner_setOnceByEcdsa_thenPqSweepMovesEverything on a clean account.
        assertEq(usdc.balanceOf(dest), 40e6);
        assertEq(dest.balance, 0.3 ether);
        assertEq(a.nonce(), 2);
        assertEq(vm.load(s, OWNER_SLOT_160), keccak256(pqPk));
        assertEq(uint256(vm.load(s, NONCE_SLOT)), 2);
        _assertLowSlotsUntouched(s);
    }

    function test_legacy144_junkInLowSlots_ownerAndNonceReadZero() public {
        uint256 pk = _stealthPk(102);
        address s = _dirty(pk);
        vm.signAndAttachDelegation(address(impl144), pk);
        LeanSphincsOwner7702Legacy144 a = LeanSphincsOwner7702Legacy144(payable(s));
        assertEq(a.pqOwner(), bytes32(0));
        assertEq(a.nonce(), 0);
        _setOwner(pk, a);
        assertEq(vm.load(s, OWNER_SLOT_144), keccak256(pqPk));
        assertEq(vm.load(s, OWNER_SLOT_160), bytes32(0), "the 144-bit variant wrote the 160-bit owner slot");
        _assertLowSlotsUntouched(s);
    }

    /// Any single junk slot other than this delegate's own namespaced slots changes nothing.
    function testFuzz_anyJunkSlot_setOwnerAndSweepUnchanged(uint256 slot, bytes32 value) public {
        vm.assume(bytes32(slot) != OWNER_SLOT_160 && bytes32(slot) != NONCE_SLOT);
        uint256 pk = _stealthPk(103);
        address s = vm.addr(pk);
        usdc.mint(s, 40e6);
        vm.deal(s, 0.3 ether);
        vm.store(s, bytes32(slot), value);
        vm.signAndAttachDelegation(address(impl), pk);
        LeanSphincsOwner7702 a = LeanSphincsOwner7702(payable(s));
        assertEq(a.pqOwner(), bytes32(0));
        assertEq(a.nonce(), 0);
        _setOwner(pk, a);
        _sweepAll(a);
        assertEq(usdc.balanceOf(dest), 40e6);
        assertEq(vm.load(s, bytes32(slot)), value, "our delegate wrote to a foreign slot");
    }

    /// Residual risk: a value already in the namespaced owner slot (only writable through an earlier delegation
    /// signed by this EOA key) reads as a PQ owner. setPqOwner then reverts OwnerAlreadySet, so the ECDSA key
    /// cannot take the account back. A wallet therefore reads pqOwner() == 0 before it signs setPqOwner, and does
    /// not delegate to this contract when the slot is not empty.
    function test_preWrittenOwnerSlot_readsAsOwner_setPqOwnerReverts() public {
        uint256 pk = _stealthPk(104);
        address s = vm.addr(pk);
        bytes32 planted = keccak256("planted by an earlier delegate");
        vm.store(s, OWNER_SLOT_160, planted);
        vm.signAndAttachDelegation(address(impl), pk);
        LeanSphincsOwner7702 a = LeanSphincsOwner7702(payable(s));
        assertTrue(a.pqOwner() != bytes32(0), "wallet check pqOwner() == 0 must fail here");
        assertEq(a.pqOwner(), planted);
        uint256 dl = block.timestamp + 1 hours;
        bytes memory sig = _ecdsa(pk, a.setOwnerDigest(keccak256(pqPk), 0, dl));
        vm.expectRevert(LeanSphincsOwner7702Base.OwnerAlreadySet.selector);
        a.setPqOwner(keccak256(pqPk), 0, dl, sig);
    }

    /// Re-delegating to the same contract keeps the namespaced owner and nonce.
    function test_redelegation_keepsOwnerAndNonce() public {
        uint256 pk = _stealthPk(105);
        address s = _dirty(pk);
        vm.signAndAttachDelegation(address(impl), pk);
        LeanSphincsOwner7702 a = LeanSphincsOwner7702(payable(s));
        _setOwner(pk, a);
        vm.signAndAttachDelegation(address(prev), pk); // a foreign delegate in between
        vm.signAndAttachDelegation(address(new LeanSphincsOwner7702(address(verifier), address(verifier).codehash)), pk);
        assertEq(a.pqOwner(), keccak256(pqPk), "owner survives a foreign delegation in between");
        assertEq(a.nonce(), 1);
        _assertLowSlotsUntouched(s);
    }
}
