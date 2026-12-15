// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "../Base.t.sol";
import {StealthSweep7702} from "../../src/vendor/StealthSweep7702.sol";
import {EXPECTED_RUNTIME_CODEHASH} from "../../src/vendor/StealthSweep7702CodeHash.sol";

/// EIP-7851 SETSELFDELEGATE as an EIP-7851 fork would apply it, reduced to what a stealth sweep relies on.
/// EIPs PR 12884 (merged 2026-12-11): EIP-7702 processes the authorization list before execution, so one
/// transaction can install an 0xef0100 delegation on an undelegated EOA, sweep it and execute SETSELFDELEGATE.
/// If the top-level call reverts, the sweep and the pending update both roll back and the account keeps the
/// initial 0xef0100 delegation.
///
/// revm cannot hold 0xef0101 code (vm.etch: "Unsupported Eip7702 version"), so the pending indicator is kept in
/// this contract's storage. That storage write lives inside the same call tree as the sweep, so the EVM itself
/// rolls it back on a top-level revert, which is exactly the property under test. The account's own authority
/// to run the opcode is modelled by naming it explicitly (in a real transaction the delegate code executes it).
///
/// Wallet rule from the same PR, as a hard check: refuse SETSELFDELEGATE unless the proposed delegate can
/// authorize spending without the account's protocol ECDSA authority. For StealthSweep7702 that is a set
/// recovery(). The delegate's runtime code hash must also equal the reviewed pin (EIPs PR 12903 style).
///
/// Liveness canary (Glaux migration notes, ethereum-magicians.org/t/22344/42): disabling the EOA key is one-way,
/// so "a recovery is set" is not enough. In the same transaction, before SETSELFDELEGATE, the non-ECDSA path must
/// actually authorize something: the recovery runs a zero-effect sweep (no tokens, no ETH, no fee) through the
/// account, and the harness checks the sweep nonce moved by exactly one and nothing left the account. The mark
/// lives in transient storage and is bound to the nonce, so it counts only for this transaction and only if no
/// other nonce-consuming step ran after it.
///
/// Fork gate (same notes): 0xA7 on a chain where EIP-7851 is not active is an invalid opcode that burns the gas
/// limit. Migration is per-chain state, so the gate is per chain id.
contract SelfDelegate7851Harness {
    mapping(address => bytes) public indicatorOf;
    mapping(uint256 => bool) public forkActive;

    error IneligibleAccount(bytes code);
    error CodeHashMismatch(bytes32 got, bytes32 pinned);
    error NoNonEcdsaPath(address account);
    error ForkNotActive(uint256 chainId);
    error CanaryMissing(address account);
    error CanaryFailed(address account);

    constructor() {
        forkActive[block.chainid] = true;
    }

    /// Test configuration: which chains have EIP-7851 active.
    function setForkActive(uint256 chainId, bool on) external {
        forkActive[chainId] = on;
    }

    function _canarySlot(address a) private pure returns (bytes32) {
        return keccak256(abi.encode("ephemeral.7851.canary", a));
    }

    /// Non-ECDSA liveness proof: recovery() performs a zero-effect sweep through the account, in this transaction.
    function runCanary(address account) external {
        StealthSweep7702 acc = StealthSweep7702(payable(account));
        address r = acc.recovery();
        if (r == address(0)) revert NoNonEcdsaPath(account);
        uint256 n = acc.sweepNonce();
        uint256 eth = account.balance;
        if (r.code.length == 0) revert CanaryFailed(account); // an EOA recovery is an ECDSA key, not a canary
        try CanaryRescuer(r).ping(account, n) {} catch { revert CanaryFailed(account); }
        if (acc.sweepNonce() != n + 1 || account.balance != eth) revert CanaryFailed(account);
        bytes32 slot = _canarySlot(account);
        uint256 mark = n + 2; // nonce after the canary, plus one so that zero means "no canary"
        assembly { tstore(slot, mark) }
    }

    function canaryMark(address account) public view returns (uint256 m) {
        bytes32 slot = _canarySlot(account);
        assembly { m := tload(slot) }
    }

    function codeOf(address a) public view returns (bytes memory) {
        bytes memory w = indicatorOf[a];
        return w.length != 0 ? w : a.code;
    }

    function setSelfDelegate(address account, address delegate, bytes32 pinnedCodeHash) external {
        bytes memory c = codeOf(account);
        // 0xef0100 (ECDSA-enabled, disables it) or 0xef0101 (redelegate, stays disabled); nothing else.
        if (c.length != 23 || c[0] != 0xef || c[1] != 0x01 || (c[2] != 0x00 && c[2] != 0x01)) {
            revert IneligibleAccount(c);
        }
        bytes32 h = keccak256(codeOf(delegate));
        if (h != pinnedCodeHash) revert CodeHashMismatch(h, pinnedCodeHash);
        if (StealthSweep7702(payable(account)).recovery() == address(0)) revert NoNonEcdsaPath(account);
        if (!forkActive[block.chainid]) revert ForkNotActive(block.chainid);
        if (canaryMark(account) != StealthSweep7702(payable(account)).sweepNonce() + 1) revert CanaryMissing(account);
        bytes32 slot = _canarySlot(account);
        assembly { tstore(slot, 0) }
        indicatorOf[account] = abi.encodePacked(hex"ef0101", delegate);
    }
}

/// The account's recovery in these tests: a contract that can prove the non-ECDSA path is live by running a
/// zero-effect sweep (StealthSweep7702 accepts a sweep from recovery() without a signature).
contract CanaryRescuer {
    function ping(address account, uint256 nonce) external {
        StealthSweep7702.Sweep memory s = StealthSweep7702.Sweep({
            to: address(this), tokens: new address[](0), sweepEth: false, feeToken: address(0), fee: 0,
            feeRecipient: address(this), nonce: nonce, deadline: block.timestamp
        });
        StealthSweep7702(payable(account)).sweep(s, "");
    }
}

/// The batch a wallet sends as the single EIP-7702 transaction's call: optional setRecovery, sweep, then
/// SETSELFDELEGATE, then an optional forced revert at the very end (the failure the PR text describes).
contract AtomicSweeper7851 {
    error ForcedRevert();

    struct Job {
        address account;
        bool setRecovery;
        address rescuer;
        uint256 recoveryDeadline;
        bytes recoverySig;
        StealthSweep7702.Sweep sweep;
        bytes sweepSig;
        address delegate;
        bytes32 pin;
        bool canary;
        bool forceRevert;
    }

    function run(SelfDelegate7851Harness h, Job calldata j) external {
        StealthSweep7702 a = StealthSweep7702(payable(j.account));
        if (j.setRecovery) a.setRecovery(j.rescuer, 0, j.recoveryDeadline, j.recoverySig);
        a.sweep(j.sweep, j.sweepSig);
        if (j.canary) h.runCanary(j.account); // liveness canary: last nonce-consuming step before the switch
        h.setSelfDelegate(j.account, j.delegate, j.pin);
        if (j.forceRevert) revert ForcedRevert();
    }
}

contract Sweep7851AtomicTest is Base {
    SelfDelegate7851Harness harness;
    AtomicSweeper7851 sweeper;
    address canonical = makeAddr("canonical-sweep7702");
    address dest = makeAddr("fresh-destination");
    address rescuer;
    string constant ARTIFACT = "out/StealthSweep7702.sol/StealthSweep7702.json";
    bytes32 constant NONCE_SLOT = bytes32(uint256(keccak256("ephemeral.stealth.sweep7702.nonce")) - 1);
    bytes32 constant RECOVERY_SLOT = bytes32(uint256(keccak256("ephemeral.stealth.sweep7702.recovery")) - 1);

    struct Snap {
        uint64 nonce;
        uint256 eth;
        uint256 tok;
        uint256 destTok;
        uint256 destEth;
        bytes32 sweepNonce;
        bytes32 recovery;
    }

    function setUp() public {
        _baseSetUp();
        harness = new SelfDelegate7851Harness();
        sweeper = new AtomicSweeper7851();
        rescuer = address(new CanaryRescuer());
        vm.etch(canonical, vm.getDeployedCode(ARTIFACT)); // default-profile runtime, the pinned build
    }

    // ---------------------------------------------------------------- EIP-712 digests computed off-account,
    // so nothing is called on the stealth address before the delegate+sweep transaction.

    function _domain(address s) internal view returns (bytes32) {
        return keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("EphemeralStealthSweep"), keccak256("1"), block.chainid, s));
    }

    function _sweepDigest(address s, StealthSweep7702.Sweep memory sw) internal view returns (bytes32) {
        bytes32 sh = keccak256(abi.encode(
            keccak256("Sweep(address to,address[] tokens,bool sweepEth,address feeToken,uint256 fee,address feeRecipient,uint256 nonce,uint256 deadline)"),
            sw.to, keccak256(abi.encodePacked(sw.tokens)), sw.sweepEth, sw.feeToken, sw.fee, sw.feeRecipient,
            sw.nonce, sw.deadline));
        return keccak256(abi.encodePacked("\x19\x01", _domain(s), sh));
    }

    function _recoveryDigest(address s, address r, uint256 nonce, uint256 deadline) internal view returns (bytes32) {
        bytes32 sh = keccak256(abi.encode(keccak256("SetRecovery(address recovery,uint256 nonce,uint256 deadline)"), r, nonce, deadline));
        return keccak256(abi.encodePacked("\x19\x01", _domain(s), sh));
    }

    function _sig(uint256 pk, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 ss) = vm.sign(pk, d);
        return abi.encodePacked(r, ss, v);
    }

    /// Undelegated, funded one-time stealth EOA and the signed batch (setRecovery nonce 0, sweep nonce 1).
    function _job(uint256 i, bool forceRevert) internal returns (uint256 pk, AtomicSweeper7851.Job memory j) {
        pk = _stealthPk(i);
        address s = vm.addr(pk);
        usdc.mint(s, 30e6);
        vm.deal(s, 0.5 ether);
        uint256 deadline = block.timestamp + 1 hours;
        j.account = s;
        j.setRecovery = true;
        j.rescuer = rescuer;
        j.recoveryDeadline = deadline;
        j.recoverySig = _sig(pk, _recoveryDigest(s, rescuer, 0, deadline));
        j.sweep = StealthSweep7702.Sweep({
            to: dest, tokens: _tokens1(), sweepEth: true, feeToken: address(0), fee: 0,
            feeRecipient: address(0), nonce: 1, deadline: deadline
        });
        j.sweepSig = _sig(pk, _sweepDigest(s, j.sweep));
        j.delegate = canonical;
        j.pin = EXPECTED_RUNTIME_CODEHASH;
        j.canary = true;
        j.forceRevert = forceRevert;
    }

    function _snap(address s) internal view returns (Snap memory x) {
        x = Snap(vm.getNonce(s), s.balance, usdc.balanceOf(s), usdc.balanceOf(dest), dest.balance,
            vm.load(s, NONCE_SLOT), vm.load(s, RECOVERY_SLOT));
    }

    function _initialDelegation() internal view returns (bytes memory) {
        return abi.encodePacked(hex"ef0100", canonical);
    }

    // ---------------------------------------------------------------- acceptance

    /// Delegate + sweep + SETSELFDELEGATE in one transaction, forced revert at the end: the authorization
    /// (processed before execution) stays, everything executed inside the call rolls back.
    function test_atomic_forcedRevert_rollsBackSweepAndPendingSelfDelegate() public {
        (uint256 pk, AtomicSweeper7851.Job memory j) = _job(301, true);
        address s = j.account;
        assertEq(s.code.length, 0, "starts undelegated");
        uint64 nonce0 = vm.getNonce(s);

        vm.signAndAttachDelegation(canonical, pk); // the tx's authorization list
        Snap memory pre = _snap(s);                 // state after authorization processing, before execution
        // Harness-defined nonce: Foundry's signAndAttachDelegation inside a test does not bump the authority
        // nonce (a real EIP-7702 tx does, during authorization processing). Either way it is set before
        // execution, so the property tested is post == pre.
        assertEq(pre.nonce, nonce0, "harness: cheatcode authorization leaves the nonce");

        vm.prank(sponsor);
        vm.expectRevert(AtomicSweeper7851.ForcedRevert.selector);
        sweeper.run(harness, j);

        Snap memory post = _snap(s);
        assertEq(s.code, _initialDelegation(), "initial 0xef0100 delegation kept");
        assertEq(harness.codeOf(s), _initialDelegation(), "code(s) is still the 7702 delegation");
        assertEq(harness.indicatorOf(s).length, 0, "no pending self-delegate (0xef0101) left");
        assertEq(post.tok, 30e6, "token balance at the stealth output unchanged");
        assertEq(post.eth, 0.5 ether, "ETH balance at the stealth output unchanged");
        assertEq(post.destTok, 0, "nothing reached the destination");
        assertEq(post.destEth, 0);
        assertEq(post.sweepNonce, bytes32(0), "sweep nonce slot rolled back");
        assertEq(post.recovery, bytes32(0), "setRecovery rolled back too");
        assertEq(post.nonce, pre.nonce, "authority nonce: authorization bump only, kept after revert");

        // The same signed batch is still valid afterwards (nonces rolled back), and lands without the revert.
        j.forceRevert = false;
        vm.prank(sponsor);
        sweeper.run(harness, j);
        assertEq(usdc.balanceOf(dest), 30e6);
        assertEq(harness.codeOf(s), abi.encodePacked(hex"ef0101", canonical));
    }

    /// Same transaction without the revert: funds at the destination, code = 0xef0101 || pinned delegate and
    /// the delegate's EXTCODEHASH equals the pin.
    function test_atomic_success_fundsAtDest_ef0101PinnedDelegate() public {
        (uint256 pk, AtomicSweeper7851.Job memory j) = _job(302, false);
        address s = j.account;
        vm.signAndAttachDelegation(canonical, pk);
        uint64 nonce1 = vm.getNonce(s);

        vm.prank(sponsor);
        sweeper.run(harness, j);

        assertEq(usdc.balanceOf(dest), 30e6, "tokens at the destination");
        assertEq(dest.balance, 0.5 ether, "ETH at the destination");
        assertEq(usdc.balanceOf(s), 0);
        assertEq(s.balance, 0);
        bytes memory code = harness.codeOf(s);
        assertEq(code, abi.encodePacked(hex"ef0101", canonical), "0xef0101 || pinned delegate");
        assertEq(code.length, 23);
        address delegate;
        assembly { delegate := shr(96, mload(add(code, 35))) }
        assertEq(delegate, canonical);
        assertEq(delegate.codehash, EXPECTED_RUNTIME_CODEHASH, "EXTCODEHASH(delegate) == pin");
        assertEq(uint256(vm.load(s, NONCE_SLOT)), 3, "setRecovery + sweep + canary");
        assertEq(address(uint160(uint256(vm.load(s, RECOVERY_SLOT)))), rescuer);
        assertEq(vm.getNonce(s), nonce1, "execution does not touch the authority nonce");

        // After the write the account is ECDSA-disabled: a second SETSELFDELEGATE only redelegates (0xef0101
        // stays 0xef0101), and the harness never produces an 0xef0100 again. It still needs a fresh canary in the
        // same transaction: one from an earlier transaction does not count (transient storage).
        harness.runCanary(s);
        vm.expectRevert(abi.encodeWithSelector(SelfDelegate7851Harness.CanaryMissing.selector, s));
        harness.setSelfDelegate(s, canonical, EXPECTED_RUNTIME_CODEHASH);
        new CanaryThenSwitch().run(harness, s, canonical, EXPECTED_RUNTIME_CODEHASH, false);
        assertEq(harness.codeOf(s), abi.encodePacked(hex"ef0101", canonical));
    }

    /// A refused SETSELFDELEGATE inside the batch is itself a top-level revert: the sweep never stands alone.
    function test_atomic_refusedSelfDelegate_rollsBackSweep() public {
        // 1. unpinned delegate (via-ir copy of the same source)
        (uint256 pk, AtomicSweeper7851.Job memory j) = _job(303, false);
        vm.signAndAttachDelegation(canonical, pk);
        j.delegate = address(drainImpl);
        vm.prank(sponsor);
        vm.expectRevert(abi.encodeWithSelector(SelfDelegate7851Harness.CodeHashMismatch.selector,
            address(drainImpl).codehash, EXPECTED_RUNTIME_CODEHASH));
        sweeper.run(harness, j);
        assertEq(usdc.balanceOf(j.account), 30e6);
        assertEq(harness.codeOf(j.account), _initialDelegation());

        // 2. EIPs PR 12884 wallet rule: no non-ECDSA path (recovery not set) -> refuse, whole batch reverts.
        // The sweep signature is re-signed for nonce 0, since setRecovery no longer runs first.
        (uint256 pk2, AtomicSweeper7851.Job memory k) = _job(304, false);
        vm.signAndAttachDelegation(canonical, pk2);
        k.setRecovery = false;
        k.sweep.nonce = 0;
        k.sweepSig = _sig(pk2, _sweepDigest(k.account, k.sweep));
        vm.prank(sponsor);
        vm.expectRevert(abi.encodeWithSelector(SelfDelegate7851Harness.NoNonEcdsaPath.selector, k.account));
        sweeper.run(harness, k);
        assertEq(usdc.balanceOf(k.account), 30e6, "funds not swept without the lock-out guard");
        assertEq(usdc.balanceOf(dest), 0);
        assertEq(harness.indicatorOf(k.account).length, 0);
    }

    // ---------------------------------------------------------------- liveness canary and fork gate

    /// No canary in the batch: SETSELFDELEGATE is refused and the whole batch (sweep included) rolls back.
    function test_canary_missing_refusesAndRollsBack() public {
        (uint256 pk, AtomicSweeper7851.Job memory j) = _job(310, false);
        vm.signAndAttachDelegation(canonical, pk);
        j.canary = false;
        vm.prank(sponsor);
        vm.expectRevert(abi.encodeWithSelector(SelfDelegate7851Harness.CanaryMissing.selector, j.account));
        sweeper.run(harness, j);
        assertEq(usdc.balanceOf(j.account), 30e6, "nothing swept");
        assertEq(harness.indicatorOf(j.account).length, 0, "ECDSA not disabled");
        assertEq(uint256(vm.load(j.account, RECOVERY_SLOT)), 0, "setRecovery rolled back too");
    }

    /// A recovery that cannot act (an EOA, i.e. just another ECDSA key) fails the canary.
    function test_canary_recoveryCannotAct_fails() public {
        (uint256 pk, AtomicSweeper7851.Job memory j) = _job(311, false);
        vm.signAndAttachDelegation(canonical, pk);
        j.rescuer = makeAddr("eoa-recovery");
        j.recoverySig = _sig(pk, _recoveryDigest(j.account, j.rescuer, 0, j.recoveryDeadline));
        vm.prank(sponsor);
        vm.expectRevert(abi.encodeWithSelector(SelfDelegate7851Harness.CanaryFailed.selector, j.account));
        sweeper.run(harness, j);
        assertEq(usdc.balanceOf(j.account), 30e6);
    }

    /// A rescuer contract whose call reverts (dead recovery) fails the canary.
    function test_canary_deadRecovery_fails() public {
        (uint256 pk, AtomicSweeper7851.Job memory j) = _job(312, false);
        vm.signAndAttachDelegation(canonical, pk);
        j.rescuer = address(new DeadRescuer());
        j.recoverySig = _sig(pk, _recoveryDigest(j.account, j.rescuer, 0, j.recoveryDeadline));
        vm.prank(sponsor);
        vm.expectRevert(abi.encodeWithSelector(SelfDelegate7851Harness.CanaryFailed.selector, j.account));
        sweeper.run(harness, j);
    }

    /// A canary followed by another nonce-consuming step, or run in an earlier transaction, no longer counts.
    function test_canary_staleAfterAnotherStep_orEarlierTx() public {
        (uint256 pk, AtomicSweeper7851.Job memory j) = _job(313, false);
        address s = j.account;
        vm.signAndAttachDelegation(canonical, pk);
        StealthSweep7702(payable(s)).setRecovery(j.rescuer, 0, j.recoveryDeadline, j.recoverySig);
        CanaryThenSwitch b = new CanaryThenSwitch();

        vm.expectRevert(abi.encodeWithSelector(SelfDelegate7851Harness.CanaryMissing.selector, s));
        b.run(harness, s, canonical, EXPECTED_RUNTIME_CODEHASH, true); // canary, then another recovery step

        harness.runCanary(s); // earlier transaction
        assertEq(harness.canaryMark(s), 0, "transient: gone after the transaction");
        vm.expectRevert(abi.encodeWithSelector(SelfDelegate7851Harness.CanaryMissing.selector, s));
        harness.setSelfDelegate(s, canonical, EXPECTED_RUNTIME_CODEHASH);

        b.run(harness, s, canonical, EXPECTED_RUNTIME_CODEHASH, false);
        assertEq(harness.codeOf(s), abi.encodePacked(hex"ef0101", canonical));
    }

    /// Fork gate: on a chain where 0xA7 is not active the wallet refuses, and the batch rolls back.
    function test_forkGate_notActive_refuses() public {
        (uint256 pk, AtomicSweeper7851.Job memory j) = _job(314, false);
        vm.signAndAttachDelegation(canonical, pk);
        harness.setForkActive(block.chainid, false);
        vm.prank(sponsor);
        vm.expectRevert(abi.encodeWithSelector(SelfDelegate7851Harness.ForkNotActive.selector, block.chainid));
        sweeper.run(harness, j);
        assertEq(usdc.balanceOf(j.account), 30e6);
        assertEq(harness.indicatorOf(j.account).length, 0);
    }

    /// Migration is per-chain: 0xef0101 on one chain says nothing about another, where the same ECDSA key still
    /// controls the same address and the fork may not be active.
    function test_perChain_migrationDoesNotCarryOver() public {
        (uint256 pk, AtomicSweeper7851.Job memory j) = _job(315, false);
        address s = j.account;
        vm.signAndAttachDelegation(canonical, pk);
        uint256 home = block.chainid;
        vm.prank(sponsor);
        sweeper.run(harness, j);
        assertEq(harness.codeOf(s), abi.encodePacked(hex"ef0101", canonical), "migrated on the home chain");

        SelfDelegate7851Harness other = new SelfDelegate7851Harness(); // the other chain's state
        uint256 otherChain = home + 1;
        vm.chainId(otherChain);
        assertEq(other.codeOf(s), abi.encodePacked(hex"ef0100", canonical), "still ECDSA-enabled elsewhere");
        assertFalse(other.forkActive(otherChain), "fork gate is per chain id");
        CanaryThenSwitch b = new CanaryThenSwitch();
        vm.expectRevert(abi.encodeWithSelector(SelfDelegate7851Harness.ForkNotActive.selector, otherChain));
        b.run(other, s, canonical, EXPECTED_RUNTIME_CODEHASH, false);
        other.setForkActive(otherChain, true);
        b.run(other, s, canonical, EXPECTED_RUNTIME_CODEHASH, false); // its own canary, on its own chain
        assertEq(other.codeOf(s), abi.encodePacked(hex"ef0101", canonical));
        vm.chainId(home);
    }

    /// chfast style forward-compatible restriction: EIP-7851 says contracts that cannot be upgraded must not
    /// rely on the 0xef0101 account's own code size or code hash (a later fork may let it hold regular code,
    /// e.g. SETCODEFROM of EIP-8298). The checks above only read the 23-byte indicator and the delegate's
    /// code hash, and the harness fails closed on any other code shape at the account.
    function test_forwardCompat_failsClosedOnUnknownAccountCode() public {
        RecordingHarness h = new RecordingHarness();
        address a = makeAddr("setcodefrom-account");
        bytes[5] memory shapes = [
            bytes(hex"6080604052"),                                  // regular code (future SETCODEFROM)
            abi.encodePacked(hex"ef0102", canonical),                // unknown indicator version
            abi.encodePacked(hex"ef0101", canonical, hex"00"),       // 24 bytes
            abi.encodePacked(hex"ef01", canonical),                  // 22 bytes, no version byte
            bytes(hex"00")                                           // anything else that is not a delegation
        ];
        for (uint256 i; i < shapes.length; ++i) {
            h.record(a, shapes[i]);
            vm.expectRevert(abi.encodeWithSelector(SelfDelegate7851Harness.IneligibleAccount.selector, shapes[i]));
            h.setSelfDelegate(a, canonical, EXPECTED_RUNTIME_CODEHASH);
        }
        // undelegated EOA (empty code): no 7702 authority yet, so no SETSELFDELEGATE either
        address fresh = makeAddr("undelegated");
        vm.expectRevert(abi.encodeWithSelector(SelfDelegate7851Harness.IneligibleAccount.selector, bytes("")));
        h.setSelfDelegate(fresh, canonical, EXPECTED_RUNTIME_CODEHASH);
    }
}

/// Canary and SETSELFDELEGATE in one transaction; optionally one more recovery step in between (must fail).
contract CanaryThenSwitch {
    function run(SelfDelegate7851Harness h, address account, address delegate, bytes32 pin, bool extraStep) external {
        h.runCanary(account);
        if (extraStep) {
            StealthSweep7702 a = StealthSweep7702(payable(account));
            CanaryRescuer(a.recovery()).ping(account, a.sweepNonce());
        }
        h.setSelfDelegate(account, delegate, pin);
    }
}

/// Test-only: a recovery contract whose call always reverts.
contract DeadRescuer {
    function ping(address, uint256) external pure {
        revert("dead");
    }
}

/// Test-only: lets the forward-compat test place code shapes revm refuses to hold.
contract RecordingHarness is SelfDelegate7851Harness {
    function record(address a, bytes calldata c) external {
        indicatorOf[a] = c;
    }
}
