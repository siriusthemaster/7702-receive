// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {StealthSweep7702} from "../../src/vendor/StealthSweep7702.sol";
import {EXPECTED_RUNTIME_CODEHASH} from "../../src/vendor/StealthSweep7702CodeHash.sol";
import {PinnedSweepEntry7702} from "../../src/PinnedSweepEntry7702.sol";
import {MockERC20Permit} from "../mocks/MockERC20Permit.sol";

/// @title OptionAHandler
/// @notice D-108 stateful fuzz handler for the Option A gasless sweep: real EIP-7702 delegations
/// (vm.signAndAttachDelegation), real ECDSA signatures, the real StealthSweep7702 delegate and the real
/// PinnedSweepEntry7702 sponsor entry. Honest actions record what the stealth keys authorized in ghost
/// variables; attacker actions try every unauthorized path and count any that succeed.
/// @author Sirius (@siriusthemaster)
contract OptionAHandler is Test {
    uint256 internal constant N = 3;

    StealthSweep7702 public immutable impl;
    PinnedSweepEntry7702 public immutable entry;
    MockERC20Permit public immutable usdc;

    address public immutable sponsor = makeAddr("inv-sponsor");
    address public immutable receiver = makeAddr("inv-receiver");
    address public immutable attacker = makeAddr("inv-attacker");
    uint256 internal immutable attackerPk = uint256(keccak256("inv-attacker-key")) % type(uint128).max + 1;

    uint256[N] internal pks;
    address[N] public stealths;
    /// Stealth account delegated to a one-byte mutation of the reviewed delegate: must never be drainable
    /// through the entry.
    address public fakeStealth;
    uint256 internal fakePk;

    // Ghosts.
    uint256 public ghostMinted;
    uint256 public ghostEthDealt;
    uint256 public ghostToReceiver;
    uint256 public ghostEthToReceiver;
    uint256 public ghostFeesToSponsor;
    uint256[N] public ghostSweeps;
    uint256 public ghostUnauthorizedSuccess;
    uint256 public ghostReplaySuccess;
    uint256 public ghostFeeToNonSponsorSuccess;
    uint256 public ghostFakeDelegateSuccess;
    uint256 public ghostFakeMinted;
    mapping(bytes32 => uint256) public calls;

    // Last accepted sweep per stealth, for replay attempts.
    StealthSweep7702.Sweep[N] internal last;
    bytes[N] internal lastSig;
    bool[N] internal hasLast;

    constructor(StealthSweep7702 impl_, PinnedSweepEntry7702 entry_, MockERC20Permit usdc_) {
        impl = impl_;
        entry = entry_;
        usdc = usdc_;
        for (uint256 i; i < N; ++i) {
            pks[i] = uint256(keccak256(abi.encode("inv-stealth", i))) % type(uint128).max + 1;
            stealths[i] = vm.addr(pks[i]);
            vm.signAndAttachDelegation(address(impl), pks[i]);
        }
        bytes memory code = address(impl).code;
        code[code.length - 1] = bytes1(uint8(code[code.length - 1]) ^ 0x01);
        address fake = makeAddr("inv-fake-delegate");
        vm.etch(fake, code);
        fakePk = uint256(keccak256("inv-fake-stealth")) % type(uint128).max + 1;
        fakeStealth = vm.addr(fakePk);
        vm.signAndAttachDelegation(fake, fakePk);
    }

    function _i(uint256 seed) internal pure returns (uint256) {
        return seed % N;
    }

    function _tokens() internal view returns (address[] memory t) {
        t = new address[](1);
        t[0] = address(usdc);
    }

    function _sign(uint256 pk, address account, StealthSweep7702.Sweep memory sw) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, StealthSweep7702(payable(account)).sweepDigest(sw));
        return abi.encodePacked(r, s, v);
    }

    function _honest(uint256 i, uint256 fee, bool eth) internal view returns (StealthSweep7702.Sweep memory sw) {
        address s = stealths[i];
        sw = StealthSweep7702.Sweep({
            to: receiver,
            tokens: _tokens(),
            sweepEth: eth,
            feeToken: address(usdc),
            fee: fee,
            feeRecipient: fee == 0 ? address(0) : sponsor,
            nonce: StealthSweep7702(payable(s)).sweepNonce(),
            deadline: block.timestamp + 1 hours
        });
    }

    // ------------------------------------------------------------------ honest actions

    function fund(uint256 seed, uint96 amount, uint64 eth) external {
        calls["fund"]++;
        address s = stealths[_i(seed)];
        usdc.mint(s, amount);
        vm.deal(s, s.balance + eth);
        ghostMinted += amount;
        ghostEthDealt += eth;
    }

    function fundFake(uint96 amount) external {
        calls["fundFake"]++;
        usdc.mint(fakeStealth, amount);
        ghostFakeMinted += amount;
    }

    /// Stealth key signs a sweep to the receiver with an optional fee to the sponsor; the sponsor submits
    /// it through the pinned entry.
    function honestSweep(uint256 seed, uint256 feeSeed, bool eth) external {
        calls["honestSweep"]++;
        uint256 i = _i(seed);
        address s = stealths[i];
        uint256 bal = usdc.balanceOf(s);
        uint256 ethBal = s.balance;
        uint256 fee = bal == 0 ? 0 : bound(feeSeed, 0, bal);
        StealthSweep7702.Sweep memory sw = _honest(i, fee, eth);
        bytes memory sig = _sign(pks[i], s, sw);
        vm.prank(sponsor);
        entry.sweep(s, sw, sig);
        ghostFeesToSponsor += fee;
        ghostToReceiver += bal - fee;
        if (eth) ghostEthToReceiver += ethBal;
        ghostSweeps[i]++;
        last[i] = sw;
        lastSig[i] = sig;
        hasLast[i] = true;
    }

    // ------------------------------------------------------------------ attacker actions

    function _tryEntry(address from, address s, StealthSweep7702.Sweep memory sw, bytes memory sig)
        internal
        returns (bool ok)
    {
        vm.prank(from);
        try entry.sweep(s, sw, sig) {
            ok = true;
        } catch {}
    }

    function _tryDirect(address from, address s, StealthSweep7702.Sweep memory sw, bytes memory sig)
        internal
        returns (bool ok)
    {
        vm.prank(from);
        try StealthSweep7702(payable(s)).sweep(sw, sig) {
            ok = true;
        } catch {}
    }

    /// Attacker signs with its own key a sweep that pays itself, through the entry and directly.
    function forgedSweep(uint256 seed, bool direct, bool eth) external {
        calls["forgedSweep"]++;
        address s = stealths[_i(seed)];
        StealthSweep7702.Sweep memory sw = _honest(_i(seed), 0, eth);
        sw.to = attacker;
        bytes memory sig = _sign(attackerPk, s, sw);
        bool ok = direct ? _tryDirect(attacker, s, sw, sig) : _tryEntry(attacker, s, sw, sig);
        if (ok) ghostUnauthorizedSuccess++;
    }

    /// Attacker takes a genuine stealth signature over a sweep to the receiver and changes a field.
    function redirectSignedSweep(uint256 seed, uint8 field, uint256 v, bool direct) external {
        calls["redirectSignedSweep"]++;
        uint256 i = _i(seed);
        address s = stealths[i];
        uint256 bal = usdc.balanceOf(s);
        StealthSweep7702.Sweep memory sw = _honest(i, bal / 10, true);
        bytes memory sig = _sign(pks[i], s, sw);
        uint8 f = field % 4;
        if (f == 0) sw.to = attacker;
        else if (f == 1) sw.feeRecipient = attacker;
        else if (f == 2) sw.fee = bound(v, sw.fee + 1, type(uint128).max);
        else sw.feeToken = address(0);
        bool ok = direct ? _tryDirect(attacker, s, sw, sig) : _tryEntry(attacker, s, sw, sig);
        if (ok) ghostUnauthorizedSuccess++;
    }

    /// Arbitrary signature bytes and Sweep fields from any caller other than the stealth account.
    function garbageSweep(
        uint256 seed,
        address caller,
        address to,
        address feeRecipient,
        uint256 fee,
        uint256 nonce,
        bytes calldata sig,
        bool direct
    ) external {
        calls["garbageSweep"]++;
        address s = stealths[_i(seed)];
        if (caller == s || caller == address(0)) caller = attacker;
        StealthSweep7702.Sweep memory sw = StealthSweep7702.Sweep(
            to, _tokens(), true, address(usdc), fee, feeRecipient, nonce, block.timestamp + 1 hours
        );
        bool ok = direct ? _tryDirect(caller, s, sw, sig) : _tryEntry(caller, s, sw, sig);
        if (ok) ghostUnauthorizedSuccess++;
    }

    /// Attacker tries to name itself recovery with a bad signature.
    function hijackRecovery(uint256 seed, bytes calldata sig) external {
        calls["hijackRecovery"]++;
        address s = stealths[_i(seed)];
        uint256 n = StealthSweep7702(payable(s)).sweepNonce();
        vm.prank(attacker);
        try StealthSweep7702(payable(s)).setRecovery(attacker, n, block.timestamp + 1 hours, sig) {
            ghostUnauthorizedSuccess++;
        } catch {}
    }

    /// Replay the last accepted sweep and signature, by the sponsor or the attacker, via entry or direct.
    function replay(uint256 seed, bool byAttacker, bool direct) external {
        calls["replay"]++;
        uint256 i = _i(seed);
        if (!hasLast[i]) return;
        address from = byAttacker ? attacker : sponsor;
        bool ok = direct ? _tryDirect(from, stealths[i], last[i], lastSig[i]) : _tryEntry(from, stealths[i], last[i], lastSig[i]);
        if (ok) ghostReplaySuccess++;
    }

    /// A valid stealth signature with a fee to the sponsor, submitted through the entry by someone else.
    function feeToNonSponsor(uint256 seed, uint256 feeSeed) external {
        calls["feeToNonSponsor"]++;
        uint256 i = _i(seed);
        address s = stealths[i];
        uint256 bal = usdc.balanceOf(s);
        if (bal == 0) return;
        StealthSweep7702.Sweep memory sw = _honest(i, bound(feeSeed, 1, bal), false);
        bytes memory sig = _sign(pks[i], s, sw);
        if (_tryEntry(attacker, s, sw, sig)) ghostFeeToNonSponsorSuccess++;
    }

    /// The fake stealth's own key signs a perfectly valid sweep, but its delegate code is not the pinned
    /// build: the entry must refuse it.
    function fakeDelegateSweep(bool eth) external {
        calls["fakeDelegateSweep"]++;
        StealthSweep7702.Sweep memory sw = StealthSweep7702.Sweep({
            to: receiver,
            tokens: _tokens(),
            sweepEth: eth,
            feeToken: address(usdc),
            fee: 0,
            feeRecipient: address(0),
            nonce: StealthSweep7702(payable(fakeStealth)).sweepNonce(),
            deadline: block.timestamp + 1 hours
        });
        bytes memory sig = _sign(fakePk, fakeStealth, sw);
        if (_tryEntry(sponsor, fakeStealth, sw, sig)) ghostFakeDelegateSuccess++;
    }

    function warp(uint32 dt) external {
        calls["warp"]++;
        vm.warp(block.timestamp + dt);
    }

    // ------------------------------------------------------------------ views for the invariants

    function stealthPk(uint256 i) external view returns (uint256) {
        return pks[i];
    }

    function totalStealthUsdc() external view returns (uint256 t) {
        for (uint256 i; i < N; ++i) t += usdc.balanceOf(stealths[i]);
    }
}

/// @title OptionAInvariant
/// @notice D-108 stateful invariant suite for Option A. Seeded from the commit SHA by scripts/fv-d108.sh
/// (forge test --fuzz-seed 0x<git rev-parse HEAD>), so a run is reproducible from the commit it tested.
/// @author Sirius (@siriusthemaster)
/// @dev Properties use forge's statefulFuzz_ invariant prefix, not invariant_, so a plain `halmos` run (CI)
/// does not try to treat this Foundry handler suite as a Halmos invariant target.
/// forge-config: default.invariant.runs = 64
/// forge-config: default.invariant.depth = 64
/// forge-config: default.invariant.fail-on-revert = true
contract OptionAInvariant is Test {
    OptionAHandler internal h;
    StealthSweep7702 internal impl;
    PinnedSweepEntry7702 internal entry;
    MockERC20Permit internal usdc;

    function setUp() public {
        impl = new StealthSweep7702();
        entry = new PinnedSweepEntry7702(EXPECTED_RUNTIME_CODEHASH);
        usdc = new MockERC20Permit("USD Coin", "USDC");
        h = new OptionAHandler(impl, entry, usdc);
        targetContract(address(h));
    }

    /// Zero unauthorized drain: no attacker path ever succeeded, the attacker holds nothing, and every unit
    /// that left a stealth account went where a stealth key signed it to go.
    function statefulFuzz_zeroUnauthorizedDrain() public view {
        assertEq(h.ghostUnauthorizedSuccess(), 0, "unauthorized sweep succeeded");
        assertEq(usdc.balanceOf(h.attacker()), 0, "attacker got tokens");
        assertEq(h.attacker().balance, 0, "attacker got ETH");
        assertEq(usdc.balanceOf(h.receiver()), h.ghostToReceiver(), "receiver != signed amount");
        assertEq(h.receiver().balance, h.ghostEthToReceiver(), "receiver ETH != signed amount");
        assertEq(
            h.totalStealthUsdc() + h.ghostToReceiver() + h.ghostFeesToSponsor(),
            h.ghostMinted(),
            "token conservation"
        );
    }

    /// Fee to sponsor only: the sponsor got exactly the signed fees, and no entry call paid a fee to anyone
    /// but its submitter.
    function statefulFuzz_feeToSponsorOnly() public view {
        assertEq(usdc.balanceOf(h.sponsor()), h.ghostFeesToSponsor(), "sponsor != signed fees");
        assertEq(h.ghostFeeToNonSponsorSuccess(), 0, "fee paid to a non-submitter");
    }

    /// Nonce non-replay: each stealth nonce equals its count of accepted sweeps, and no replay succeeded.
    function statefulFuzz_nonceNonReplay() public view {
        for (uint256 i; i < 3; ++i) {
            assertEq(StealthSweep7702(payable(h.stealths(i))).sweepNonce(), h.ghostSweeps(i), "nonce drift");
        }
        assertEq(h.ghostReplaySuccess(), 0, "replay succeeded");
    }

    /// Delegate code hash immutability: the pin never moves, the reviewed delegate keeps the pinned code,
    /// every stealth account still designates it, and the mutated delegate never got past the pin.
    function statefulFuzz_delegateCodehashPinned() public view {
        assertEq(entry.DELEGATE_CODEHASH(), EXPECTED_RUNTIME_CODEHASH, "pin moved");
        assertEq(address(impl).codehash, EXPECTED_RUNTIME_CODEHASH, "delegate code changed");
        for (uint256 i; i < 3; ++i) {
            address s = h.stealths(i);
            assertEq(entry.delegateOf(s), address(impl), "designator changed");
            assertEq(s.code.length, 23, "stealth code not a designator");
        }
        assertEq(h.ghostFakeDelegateSuccess(), 0, "mutated delegate passed the pin");
        assertEq(usdc.balanceOf(h.fakeStealth()), h.ghostFakeMinted(), "mutated-delegate account drained");
    }
}
