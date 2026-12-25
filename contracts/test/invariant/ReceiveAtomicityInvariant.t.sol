// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {StealthSweep7702} from "../../src/vendor/StealthSweep7702.sol";
import {PrivateReceive7702} from "../../src/PrivateReceive7702.sol";
import {StealthSweepCore} from "../../src/StealthSweepCore.sol";
import {MockERC20Permit} from "../mocks/MockERC20Permit.sol";
import {ToggleToken} from "../mocks/ToggleToken.sol";

/// @title ReceiveAtomicityHandler
/// @notice D-114 stateful fuzz handler for 7702-receive batch sweeps. The main EOA carries a real EIP-7702
/// delegation to PrivateReceive7702, each one-time stealth EOA a real delegation to StealthSweep7702, and
/// every stealth authorization is a real ECDSA signature. Honest batches record what was authorized in
/// ghost variables. Poisoned batches inject exactly one failing step at a fuzzed position and record any
/// success or any state change. Replays resubmit spent authorizations.
/// @author Sirius (@siriusthemaster)
contract ReceiveAtomicityHandler is Test {
    uint256 internal constant N = 3;
    uint16 public constant CAP_BPS = 500;
    uint256 internal constant KINDS = 11;

    StealthSweep7702 public immutable sweepImpl;
    PrivateReceive7702 public immutable recvImpl;
    MockERC20Permit public immutable usdc;
    ToggleToken public immutable tog;

    address public immutable sponsor = makeAddr("d114-sponsor");
    address public immutable attacker = makeAddr("d114-attacker");
    uint256 internal immutable attackerPk = uint256(keccak256("d114-attacker-key")) % type(uint128).max + 1;
    uint256 internal immutable acctPk = uint256(keccak256("d114-account-key")) % type(uint128).max + 1;
    address public immutable acct;

    uint256[N] internal pks;
    address[N] public stealths;
    /// Funded stealth EOA with no delegation: a drain item for it must sink the whole batch.
    uint256 internal immutable barePk = uint256(keccak256("d114-bare-key")) % type(uint128).max + 1;
    address public immutable bare;

    // Ghosts.
    uint256 public ghostUsdcMinted;
    uint256 public ghostTogMinted;
    uint256 public ghostEthDealt;
    uint256[N] public ghostSweeps;
    uint256 public ghostBatches;
    uint256 public ghostLeftover; // honest batch succeeded but a swept stealth kept a listed asset
    uint256 public ghostPoisonSuccess; // a batch with a failing step succeeded
    uint256 public ghostPartialState; // a reverted batch changed observable state
    uint256 public ghostWrongReason; // a poisoned batch reverted, but not with the error its kind targets
    uint256 public ghostReplaySuccess; // a spent authorization was accepted again
    uint256 public ghostPolicyHijack;
    uint256[KINDS] public poisonRuns;
    mapping(bytes32 => uint256) public calls;

    bytes internal lastBatch;
    bool internal hasLastBatch;
    bytes[N] internal lastItemCall;
    bytes[N] internal lastItemBatch;
    bool[N] internal hasLastItem;

    constructor(StealthSweep7702 sweepImpl_, PrivateReceive7702 recvImpl_, MockERC20Permit usdc_, ToggleToken tog_) {
        sweepImpl = sweepImpl_;
        recvImpl = recvImpl_;
        usdc = usdc_;
        tog = tog_;
        acct = vm.addr(acctPk);
        vm.signAndAttachDelegation(address(recvImpl_), acctPk);
        vm.prank(acct);
        PrivateReceive7702(payable(acct)).setPolicy(CAP_BPS, sponsor);
        for (uint256 i; i < N; ++i) {
            pks[i] = uint256(keccak256(abi.encode("d114-stealth", i))) % type(uint128).max + 1;
            stealths[i] = vm.addr(pks[i]);
            vm.signAndAttachDelegation(address(sweepImpl_), pks[i]);
        }
        bare = vm.addr(barePk);
        usdc.mint(bare, 1e6);
        ghostUsdcMinted += 1e6;
    }

    function recv() public view returns (PrivateReceive7702) {
        return PrivateReceive7702(payable(acct));
    }

    function _tokens() internal view returns (address[] memory t) {
        t = new address[](2);
        t[0] = address(usdc);
        t[1] = address(tog);
    }

    function _sign(uint256 pk, address account, StealthSweep7702.Sweep memory sw) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, StealthSweep7702(payable(account)).sweepDigest(sw));
        return abi.encodePacked(r, s, v);
    }

    function _item(uint256 i, bool eth) internal view returns (StealthSweepCore.SweepItem memory it) {
        address s = stealths[i];
        StealthSweep7702.Sweep memory sw = StealthSweep7702.Sweep({
            to: acct,
            tokens: _tokens(),
            sweepEth: eth,
            feeToken: address(0),
            fee: 0,
            feeRecipient: address(0),
            nonce: StealthSweep7702(payable(s)).sweepNonce(),
            deadline: block.timestamp + 1 hours
        });
        it = StealthSweepCore.SweepItem({stealth: s, sweep: sw, sig: _sign(pks[i], s, sw)});
    }

    function _chosen(uint256 maskSeed) internal pure returns (uint256 mask, uint256 n, uint256[] memory idx) {
        mask = maskSeed % (1 << N);
        if (mask == 0) mask = 1;
        idx = new uint256[](N);
        for (uint256 i; i < N; ++i) {
            if (mask & (1 << i) != 0) idx[n++] = i;
        }
    }

    function _items(uint256[] memory idx, uint256 n, bool eth) internal view returns (StealthSweepCore.SweepItem[] memory d) {
        d = new StealthSweepCore.SweepItem[](n);
        for (uint256 k; k < n; ++k) d[k] = _item(idx[k], eth);
    }

    function _feeToken(uint256 kind) internal view returns (address) {
        uint256 k = kind % 3;
        return k == 0 ? address(usdc) : k == 1 ? address(tog) : address(0);
    }

    function _bal(address token, address a) internal view returns (uint256) {
        return token == address(0) ? a.balance : token == address(usdc) ? usdc.balanceOf(a) : tog.balanceOf(a);
    }

    function _swept(address token, uint256[] memory idx, uint256 n, bool eth) internal view returns (uint256 t) {
        for (uint256 k; k < n; ++k) {
            if (token != address(0) || eth) t += _bal(token, stealths[idx[k]]);
        }
    }

    function _none() internal pure returns (StealthSweepCore.PermitItem[] memory) {
        return new StealthSweepCore.PermitItem[](0);
    }

    /// Hash of every balance, nonce and the policy that a batch could touch.
    function snapshot() public view returns (bytes32 h) {
        address[7] memory who = [stealths[0], stealths[1], stealths[2], bare, acct, sponsor, attacker];
        for (uint256 k; k < who.length; ++k) {
            h = keccak256(abi.encode(h, usdc.balanceOf(who[k]), tog.balanceOf(who[k]), who[k].balance));
        }
        for (uint256 i; i < N; ++i) h = keccak256(abi.encode(h, StealthSweep7702(payable(stealths[i])).sweepNonce()));
        PrivateReceive7702.Policy memory p = recv().policy();
        h = keccak256(abi.encode(h, p.feeCapBps, p.sponsor, usdc.nonces(acct)));
    }

    // ------------------------------------------------------------------ honest actions

    function fund(uint256 seed, uint96 u, uint96 t, uint64 eth) external {
        calls["fund"]++;
        address s = stealths[seed % N];
        usdc.mint(s, u);
        tog.mint(s, t);
        vm.deal(s, s.balance + eth);
        ghostUsdcMinted += u;
        ghostTogMinted += t;
        ghostEthDealt += eth;
    }

    /// Sponsor submits a batch over a fuzzed subset of stealth accounts with a fee under the cap in a fuzzed
    /// fee token. Called directly, so with fail-on-revert any honest failure fails the run.
    function honestBatch(uint256 maskSeed, bool eth, uint256 feeKind, uint256 feeSeed) external {
        calls["honestBatch"]++;
        (, uint256 n, uint256[] memory idx) = _chosen(maskSeed);
        StealthSweepCore.SweepItem[] memory d = _items(idx, n, eth);
        address ft = _feeToken(feeKind);
        uint256 cap = _swept(ft, idx, n, eth) * CAP_BPS / 10_000;
        StealthSweepCore.Fee memory fee = StealthSweepCore.Fee(ft, bound(feeSeed, 0, cap));

        uint256[N] memory ethBefore;
        for (uint256 k; k < n; ++k) ethBefore[k] = stealths[idx[k]].balance;

        vm.prank(sponsor);
        recv().batchSweep(d, _none(), fee);

        ghostBatches++;
        for (uint256 k; k < n; ++k) {
            uint256 i = idx[k];
            address s = stealths[i];
            ghostSweeps[i]++;
            if (usdc.balanceOf(s) != 0 || tog.balanceOf(s) != 0) ghostLeftover++;
            if (eth ? s.balance != 0 : s.balance != ethBefore[k]) ghostLeftover++;
            StealthSweepCore.SweepItem[] memory one = new StealthSweepCore.SweepItem[](1);
            one[0] = d[k];
            lastItemCall[i] = abi.encodeCall(StealthSweep7702.sweep, (d[k].sweep, d[k].sig));
            lastItemBatch[i] =
                abi.encodeCall(PrivateReceive7702.batchSweep, (one, _none(), StealthSweepCore.Fee(address(0), 0)));
            hasLastItem[i] = true;
        }
        lastBatch = abi.encodeCall(PrivateReceive7702.batchSweep, (d, _none(), fee));
        hasLastBatch = true;
    }

    // ------------------------------------------------------------------ poisoned batches

    /// Builds an honest batch, then breaks exactly one step: one drain item at a fuzzed position, a token
    /// transfer inside a stealth sweep, or the final fee step. Every kind must revert the whole batch.
    struct Poison {
        StealthSweepCore.SweepItem[] d;
        StealthSweepCore.Fee fee;
        address submitter;
        uint256[] idx;
        uint256 n;
        bool eth;
        uint256 p;
    }

    function poisonedBatch(uint256 maskSeed, bool eth, uint256 kindSeed, uint256 posSeed, uint256 feeKind) external {
        calls["poisonedBatch"]++;
        uint256 kind = kindSeed % KINDS;
        poisonRuns[kind]++;
        if (block.timestamp < 2) vm.warp(2);
        Poison memory b;
        b.eth = eth;
        (, b.n, b.idx) = _chosen(maskSeed);
        b.p = posSeed % b.n;
        // Kinds 6 and 9 need value in motion so the broken transfer really runs.
        if (kind == 6) {
            tog.mint(stealths[b.idx[b.p]], 1);
            ghostTogMinted += 1;
        } else if (kind == 9) {
            tog.mint(stealths[b.idx[b.p]], 10_000);
            ghostTogMinted += 10_000;
        }
        b.d = _items(b.idx, b.n, eth);
        b.fee = StealthSweepCore.Fee(_feeToken(feeKind), 0);
        b.submitter = sponsor;
        _poison(b, kind, posSeed);

        bytes32 before = snapshot();
        vm.prank(b.submitter);
        try recv().batchSweep(b.d, _none(), b.fee) {
            ghostPoisonSuccess++;
        } catch (bytes memory err) {
            if (err.length < 4 || bytes4(err) != _expected(kind)) ghostWrongReason++;
        }
        tog.setMode(0, address(0));
        if (snapshot() != before) ghostPartialState++;
    }

    /// The revert each poison kind must produce, so no kind passes by failing for an unrelated reason.
    function _expected(uint256 kind) internal pure returns (bytes4) {
        if (kind == 0) return StealthSweep7702.BadNonce.selector;
        if (kind == 1 || kind == 2) return StealthSweep7702.BadSignature.selector;
        if (kind == 3) return StealthSweepCore.WrongDestination.selector;
        if (kind == 4) return StealthSweepCore.FeeRecipientRequired.selector;
        if (kind == 5) return StealthSweepCore.NotDelegated.selector;
        if (kind == 6) return StealthSweep7702.TransferFailed.selector;
        if (kind == 7) return StealthSweepCore.FeeTooHigh.selector;
        if (kind == 8) return StealthSweepCore.SponsorNotAllowed.selector;
        if (kind == 9) return StealthSweepCore.FeeTransferFailed.selector;
        return StealthSweep7702.Expired.selector;
    }

    function _poison(Poison memory b, uint256 kind, uint256 posSeed) internal {
        uint256 ip = b.idx[b.p];
        address sp = stealths[ip];
        StealthSweep7702.Sweep memory sw = b.d[b.p].sweep;
        if (kind == 0) {
            sw.nonce += 1; // signed, but not the live nonce
            b.d[b.p].sig = _sign(pks[ip], sp, sw);
        } else if (kind == 1) {
            b.d[b.p].sig = _sign(attackerPk, sp, sw); // signed by the wrong key
        } else if (kind == 2) {
            sw.fee = 1; // changed after the stealth key signed
            sw.feeRecipient = attacker;
            sw.feeToken = address(usdc);
        } else if (kind == 3) {
            sw.to = attacker; // validly signed, but not to this account
            b.d[b.p].sig = _sign(pks[ip], sp, sw);
        } else if (kind == 4) {
            sw.fee = 1; // stealth-level fee with no fee recipient
            sw.feeToken = address(usdc);
            b.d[b.p].sig = _sign(pks[ip], sp, sw);
        } else if (kind == 5) {
            b.d[b.p].stealth = bare; // not delegated to the sweep delegate
        } else if (kind == 6) {
            tog.setMode(uint8(1 + posSeed % 2), address(0)); // a token transfer returns false or reverts
        } else if (kind == 7) {
            b.fee.amount = _swept(b.fee.token, b.idx, b.n, b.eth) * CAP_BPS / 10_000 + 1; // over the cap
        } else if (kind == 8) {
            b.fee.amount = 1; // fee claimed by a submitter that is not the policy sponsor
            b.submitter = attacker;
        } else if (kind == 9) {
            b.fee.token = address(tog); // every pull succeeds, the final fee transfer fails
            b.fee.amount = 1;
            tog.setMode(4, acct);
        } else {
            sw.deadline = block.timestamp - 1; // expired
            b.d[b.p].sig = _sign(pks[ip], sp, sw);
        }
    }

    // ------------------------------------------------------------------ authorization reuse

    /// Resubmit the last accepted batch, by the sponsor or the attacker.
    function replayBatch(bool byAttacker) external {
        calls["replayBatch"]++;
        if (!hasLastBatch) return;
        bytes32 before = snapshot();
        vm.prank(byAttacker ? attacker : sponsor);
        (bool ok,) = acct.call(lastBatch);
        if (ok) ghostReplaySuccess++;
        if (snapshot() != before) ghostPartialState++;
    }

    /// Resubmit one spent stealth authorization, alone in a new batch or straight to the stealth account.
    function replayItem(uint256 seed, bool direct, bool byAttacker) external {
        calls["replayItem"]++;
        uint256 i = seed % N;
        if (!hasLastItem[i]) return;
        bytes32 before = snapshot();
        vm.prank(byAttacker ? attacker : sponsor);
        (bool ok,) = direct ? stealths[i].call(lastItemCall[i]) : acct.call(lastItemBatch[i]);
        if (ok) ghostReplaySuccess++;
        if (snapshot() != before) ghostPartialState++;
    }

    /// Anyone but the account tries to rewrite the account's fee policy.
    function hijackPolicy(uint16 cap, address s, bool viaSetup) external {
        calls["hijackPolicy"]++;
        vm.prank(attacker);
        (bool ok,) = viaSetup
            ? acct.call(abi.encodeCall(PrivateReceive7702.setup, (hex"", cap, s)))
            : acct.call(abi.encodeCall(PrivateReceive7702.setPolicy, (cap, s)));
        if (ok) ghostPolicyHijack++;
    }

    function warp(uint32 dt) external {
        calls["warp"]++;
        vm.warp(block.timestamp + dt);
    }

    // ------------------------------------------------------------------ views

    function totalUsdc() external view returns (uint256 t) {
        for (uint256 i; i < N; ++i) t += usdc.balanceOf(stealths[i]);
        t += usdc.balanceOf(bare) + usdc.balanceOf(acct) + usdc.balanceOf(sponsor) + usdc.balanceOf(attacker);
    }

    function totalTog() external view returns (uint256 t) {
        for (uint256 i; i < N; ++i) t += tog.balanceOf(stealths[i]);
        t += tog.balanceOf(acct) + tog.balanceOf(sponsor) + tog.balanceOf(attacker);
    }

    function totalEth() external view returns (uint256 t) {
        for (uint256 i; i < N; ++i) t += stealths[i].balance;
        t += acct.balance + sponsor.balance + attacker.balance;
    }
}

/// @title ReceiveAtomicityInvariant
/// @notice D-114 stateful invariant suite for 7702-receive authorization and sweep atomicity. Seeded from
/// the commit SHA by scripts/fv-d114.sh (forge test --fuzz-seed 0x<git rev-parse HEAD>), which prints the
/// seed, so a run is reproducible from the commit it tested.
/// @author Sirius (@siriusthemaster)
/// @dev statefulFuzz_ prefix (not invariant_) so a plain `halmos` run does not treat this suite as a Halmos
/// invariant target.
/// forge-config: default.invariant.runs = 64
/// forge-config: default.invariant.depth = 64
/// forge-config: default.invariant.fail-on-revert = true
contract ReceiveAtomicityInvariant is Test {
    ReceiveAtomicityHandler internal h;
    PrivateReceive7702 internal recvImpl;
    MockERC20Permit internal usdc;
    ToggleToken internal tog;

    function setUp() public {
        StealthSweep7702 sweepImpl = new StealthSweep7702();
        recvImpl = new PrivateReceive7702(address(sweepImpl), address(0x6538));
        usdc = new MockERC20Permit("USD Coin", "USDC");
        tog = new ToggleToken();
        h = new ReceiveAtomicityHandler(sweepImpl, recvImpl, usdc, tog);
        targetContract(address(h));
    }

    /// Authorization cannot be reused: each stealth nonce equals its count of accepted sweeps, no spent
    /// batch or item was accepted again, and nobody but the account changed its policy.
    function statefulFuzz_authorizationNotReusable() public view {
        for (uint256 i; i < 3; ++i) {
            assertEq(StealthSweep7702(payable(h.stealths(i))).sweepNonce(), h.ghostSweeps(i), "nonce drift");
        }
        assertEq(h.ghostReplaySuccess(), 0, "spent authorization accepted again");
        assertEq(h.ghostPolicyHijack(), 0, "policy changed by a non-self caller");
        PrivateReceive7702.Policy memory p = h.recv().policy();
        assertEq(p.feeCapBps, h.CAP_BPS(), "cap moved");
        assertEq(p.sponsor, h.sponsor(), "sponsor moved");
    }

    /// A successful sweep leaves nothing on the stealth address: every listed token is 0 and ETH is 0 when
    /// swept, for every stealth in every accepted batch. Value is conserved and never reaches the attacker.
    function statefulFuzz_successLeavesNothingOnStealth() public view {
        assertEq(h.ghostLeftover(), 0, "funds left on a swept stealth address");
        assertEq(h.totalUsdc(), h.ghostUsdcMinted(), "usdc conservation");
        assertEq(h.totalTog(), h.ghostTogMinted(), "tog conservation");
        assertEq(h.totalEth(), h.ghostEthDealt(), "eth conservation");
        assertEq(usdc.balanceOf(h.attacker()), 0, "attacker got usdc");
        assertEq(tog.balanceOf(h.attacker()), 0, "attacker got tog");
        assertEq(h.attacker().balance, 0, "attacker got eth");
    }

    /// Any failed step reverts the whole transaction: no poisoned batch succeeded, and no reverted batch or
    /// replay changed any balance, nonce or the policy. Each poisoned batch reverted with the error of the
    /// step it broke.
    function statefulFuzz_failedStepRevertsAll() public view {
        assertEq(h.ghostPoisonSuccess(), 0, "batch with a failing step succeeded");
        assertEq(h.ghostPartialState(), 0, "reverted batch changed state");
        assertEq(h.ghostWrongReason(), 0, "poisoned batch reverted for an unrelated reason");
    }

    /// Prints per-kind coverage once per run (forge -vv shows it).
    function afterInvariant() public view {
        string memory line = "D-114 poison kinds";
        for (uint256 k; k < 11; ++k) line = string.concat(line, " ", vm.toString(h.poisonRuns(k)));
        console2.log(line);
        console2.log(string.concat("D-114 honest batches ", vm.toString(h.ghostBatches())));
    }
}
