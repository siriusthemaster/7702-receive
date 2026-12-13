// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "../Base.t.sol";
import {StealthSweep7702} from "../../src/vendor/StealthSweep7702.sol";

/// EIP-7851 (EIPs PR 12884) SETSELFDELEGATE with the spec's pending indicator and deferred write, for the
/// cases EIPs PR 12921 listed as "from EIP text only, not tested yet":
///   case 3: revert in an intermediate frame, case 4: two SETSELFDELEGATE in one tx, case 5: regular contract.
///
/// Harness limits, stated plainly: revm cannot hold 0xef0101 code (vm.etch: "Unsupported Eip7702 version"),
/// so written indicators live in committedOf. The pending indicator lives in this contract's storage, which
/// the EVM rolls back with every reverting or halting frame, exactly the revert semantics the spec gives
/// pending indicators. The end of the top-level frame is driven by the test (endTopLevelFrame) right after
/// the top-level call returns successfully. Authority is named explicitly (self-only in a real client). An
/// exceptional halt is modelled as a revert with a reason (a real halt also consumes all frame gas).
contract SetSelfDelegate7851Model {
    uint256 public constant ACCESS_GAS = 100;
    uint256 public constant WRITE_GAS = 9000;

    enum HaltReason { None, StaticContext, NotDelegationIndicator, ZeroDelegate }
    error Halt(HaltReason reason);

    mapping(address => bytes) public committedOf;
    mapping(address => bytes) internal pendingOf;
    address[] internal pendingAccounts;

    function codeOf(address a) public view returns (bytes memory) {
        bytes memory w = committedOf[a];
        return w.length != 0 ? w : a.code;
    }

    /// Test-only introspection. No instruction returns a pending indicator.
    function pendingOfForTest(address a) external view returns (bytes memory) {
        return pendingOf[a];
    }

    function setSelfDelegate(address authority, address delegate, bool isStatic) external returns (uint256 gas) {
        bytes memory c = codeOf(authority); // raw code in state, not the pending one
        if (isStatic) revert Halt(HaltReason.StaticContext);
        if (c.length != 23 || c[0] != 0xef || c[1] != 0x01 || (c[2] != 0x00 && c[2] != 0x01)) {
            revert Halt(HaltReason.NotDelegationIndicator);
        }
        if (delegate == address(0)) revert Halt(HaltReason.ZeroDelegate);
        bytes memory ind = abi.encodePacked(hex"ef0101", delegate);
        bytes memory p = pendingOf[authority];
        bytes memory cmp = p.length != 0 ? p : c;
        gas = ACCESS_GAS + (keccak256(ind) != keccak256(cmp) ? WRITE_GAS : 0);
        if (p.length == 0) pendingAccounts.push(authority);
        pendingOf[authority] = ind; // replaces any recorded before
    }

    /// The protocol write when the top-level frame ended without revert or halt. Charges no gas, cannot fail.
    function endTopLevelFrame() external {
        for (uint256 i; i < pendingAccounts.length; ++i) {
            address a = pendingAccounts[i];
            committedOf[a] = pendingOf[a];
            delete pendingOf[a];
        }
        delete pendingAccounts;
    }
}

/// Frames of one EIP-7702 transaction calling the stealth account. Each external self-call is a real EVM
/// call frame, so its storage writes (sweep nonce, balances, pending indicator) roll back if it reverts.
contract FrameBatch7851 {
    error MidRevert();
    error SiblingRevert();

    SetSelfDelegate7851Model public immutable model;
    bytes public observedDuringTx;

    constructor(SetSelfDelegate7851Model m) {
        model = m;
    }

    function frameSweepAndDelegate(address s, StealthSweep7702.Sweep calldata sw, bytes calldata sig, address d) external {
        StealthSweep7702(payable(s)).sweep(sw, sig);
        model.setSelfDelegate(s, d, false); // ends this frame in a real client
    }

    function frameInner(address s, address d) external {
        model.setSelfDelegate(s, d, false);
    }

    function frameMidThenRevert(address s, address d) external {
        this.frameInner(s, d);
        revert MidRevert();
    }

    function frameSiblingRecordThenRevert(address s, address d) external {
        this.frameInner(s, d);
        revert SiblingRevert();
    }

    /// case 3a: A = sweep + record d1; B = record d2 in a child frame, then B reverts (caught). Top-level ok.
    function runSiblingRevert(address s, StealthSweep7702.Sweep calldata sw, bytes calldata sig, address d1, address d2)
        external
    {
        this.frameSweepAndDelegate(s, sw, sig, d1);
        try this.frameSiblingRecordThenRevert(s, d2) {} catch {}
        observedDuringTx = model.codeOf(s);
    }

    /// case 3b: sweep frame lands without recording; mid frame calls inner (records d1), then mid reverts.
    function runIntermediateRevert(address s, StealthSweep7702.Sweep calldata sw, bytes calldata sig, address d1)
        external
    {
        StealthSweep7702(payable(s)).sweep(sw, sig);
        try this.frameMidThenRevert(s, d1) {} catch {}
        observedDuringTx = model.codeOf(s);
    }

    /// case 4 inside one transaction: two sibling frames record d1 then d2.
    function runTwo(address s, address d1, address d2) external returns (uint256 g1, uint256 g2) {
        g1 = model.setSelfDelegate(s, d1, false);
        g2 = model.setSelfDelegate(s, d2, false);
        observedDuringTx = model.codeOf(s);
    }
}

contract Sweep7851CasesTest is Base {
    SetSelfDelegate7851Model model;
    FrameBatch7851 batch;
    // Same delegate addresses as vectors/eip-7851/cases.json
    address constant D0 = 0xD0D0d0d0d0D0D0d0D0D0D0D0d0D0d0d0d0d0D0D0;
    address constant D1 = 0xD1d1d1D1d1d1D1d1D1D1D1d1d1D1D1D1d1D1d1d1;
    address constant D2 = 0xd2D2D2D2d2d2d2d2D2d2d2d2D2d2D2d2D2d2D2d2;
    address dest = makeAddr("fresh-destination");
    string constant ARTIFACT = "out/StealthSweep7702.sol/StealthSweep7702.json";
    string vectors;

    function setUp() public {
        _baseSetUp();
        model = new SetSelfDelegate7851Model();
        batch = new FrameBatch7851(model);
        bytes memory rt = vm.getDeployedCode(ARTIFACT);
        vm.etch(D0, rt);
        vm.etch(D1, rt);
        vm.etch(D2, rt);
        vectors = vm.readFile("../vectors/eip-7851/cases.json");
    }

    function _vec(string memory id, string memory field) internal view returns (bytes memory) {
        return vm.parseJsonBytes(vectors, string.concat(".cases.", id, ".expected.", field));
    }

    function _ind(bytes3 p, address d) internal pure returns (bytes memory) {
        return abi.encodePacked(p, d);
    }

    function _domain(address s) internal view returns (bytes32) {
        return keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("EphemeralStealthSweep"), keccak256("1"), block.chainid, s));
    }

    function _sweepSig(uint256 pk, address s, StealthSweep7702.Sweep memory sw) internal view returns (bytes memory) {
        bytes32 sh = keccak256(abi.encode(
            keccak256("Sweep(address to,address[] tokens,bool sweepEth,address feeToken,uint256 fee,address feeRecipient,uint256 nonce,uint256 deadline)"),
            sw.to, keccak256(abi.encodePacked(sw.tokens)), sw.sweepEth, sw.feeToken, sw.fee, sw.feeRecipient,
            sw.nonce, sw.deadline));
        (uint8 v, bytes32 r, bytes32 ss) = vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", _domain(s), sh)));
        return abi.encodePacked(r, ss, v);
    }

    /// Funded undelegated stealth EOA, delegated to D0 by the tx's authorization list, plus a signed sweep.
    function _setup(uint256 i) internal returns (address s, StealthSweep7702.Sweep memory sw, bytes memory sig) {
        uint256 pk = _stealthPk(i);
        s = vm.addr(pk);
        usdc.mint(s, 30e6);
        vm.deal(s, 0.5 ether);
        vm.signAndAttachDelegation(D0, pk);
        sw = StealthSweep7702.Sweep({
            to: dest, tokens: _tokens1(), sweepEth: true, feeToken: address(0), fee: 0,
            feeRecipient: address(0), nonce: 0, deadline: block.timestamp + 1 hours
        });
        sig = _sweepSig(pk, s, sw);
    }

    // ------------------------------------------------------------------ case 3

    function test_case3a_siblingFrameRevert_keepsEarlierPending() public {
        (address s, StealthSweep7702.Sweep memory sw, bytes memory sig) = _setup(401);
        vm.prank(sponsor);
        batch.runSiblingRevert(s, sw, sig, D1, D2);
        assertEq(batch.observedDuringTx(), _ind(0xef0100, D0), "until the write every observer sees ef0100||D0");
        assertEq(model.pendingOfForTest(s), _ind(0xef0101, D1), "sibling revert restored pending to D1, not D2");
        model.endTopLevelFrame();
        assertEq(model.codeOf(s), _ind(0xef0101, D1));
        assertEq(model.codeOf(s), _vec("c3a_siblingFrameRevert_keepsEarlierPending", "finalCode"), "matches TS vector");
        assertEq(usdc.balanceOf(dest), 30e6, "sweep in frame A stays");
        assertEq(dest.balance, 0.5 ether);
    }

    function test_case3b_intermediateRevert_discardsInnerPending_sweepStays() public {
        (address s, StealthSweep7702.Sweep memory sw, bytes memory sig) = _setup(402);
        vm.prank(sponsor);
        batch.runIntermediateRevert(s, sw, sig, D1);
        assertEq(model.pendingOfForTest(s).length, 0, "inner pending rolled back with the reverting mid frame");
        model.endTopLevelFrame();
        assertEq(model.codeOf(s), _ind(0xef0100, D0), "no write: ECDSA delegation kept");
        assertEq(s.code, _ind(0xef0100, D0));
        assertEq(model.codeOf(s), _vec("c3b_intermediateRevert_discardsInnerPending", "finalCode"), "matches TS vector");
        assertEq(usdc.balanceOf(dest), 30e6, "outer success keeps the sweep");
    }

    // ------------------------------------------------------------------ case 4

    function test_case4_twoSetSelfDelegate_lastWins_singleWrite() public {
        (address s,,) = _setup(403);
        (uint256 g1, uint256 g2) = batch.runTwo(s, D1, D2);
        assertEq(g1, 9100);
        assertEq(g2, 9100, "D2 differs from pending D1");
        assertEq(batch.observedDuringTx(), _ind(0xef0100, D0));
        model.endTopLevelFrame();
        assertEq(model.codeOf(s), _ind(0xef0101, D2), "single final 0xef0101||D2");
        assertEq(model.codeOf(s), _vec("c4a_twoSetSelfDelegate_lastWins", "finalCode"), "matches TS vector");
        assertEq(model.pendingOfForTest(s).length, 0, "pending cleared after the write");

        // next tx: same indicator as code -> access gas only; D1 then D1 -> write once
        assertEq(model.setSelfDelegate(s, D2, false), 100);
        assertEq(model.setSelfDelegate(s, D1, false), 9100);
        assertEq(model.setSelfDelegate(s, D1, false), 100);
        model.endTopLevelFrame();
        assertEq(model.codeOf(s), _ind(0xef0101, D1));
    }

    function test_case4_sameDelegateFromEf0100_isAWrite() public {
        (address s,,) = _setup(404);
        assertEq(model.setSelfDelegate(s, D0, false), 9100, "ef0101||D0 differs from ef0100||D0");
        model.endTopLevelFrame();
        assertEq(model.codeOf(s), _vec("c4d_sameDelegateFromEf0100_isWrite", "finalCode"));
    }

    // ------------------------------------------------------------------ case 5

    /// Real EVM, today: 0xA7 is undefined in Prague, so a regular contract executing it halts and burns all
    /// forwarded gas. EIP-7851 keeps that: a regular contract's code is not a delegation indicator.
    function test_case5_regularContract_realEvmHalts_andModelHalts() public {
        address regular = makeAddr("regular-contract");
        bytes memory rt = abi.encodePacked(hex"73", D1, hex"a7"); // PUSH20 D1, SETSELFDELEGATE
        vm.etch(regular, rt);
        assertEq(rt, vm.parseJsonBytes(vectors, ".cases.c5a_regularContract_halts.pre.code"), "same bytecode as vector");
        uint256 g0 = gasleft();
        (bool ok, bytes memory ret) = regular.call{gas: 50_000}("");
        uint256 used = g0 - gasleft();
        assertFalse(ok, "exceptional halt");
        assertEq(ret.length, 0);
        assertGe(used, 50_000, "all forwarded gas consumed");

        vm.expectRevert(abi.encodeWithSelector(SetSelfDelegate7851Model.Halt.selector,
            SetSelfDelegate7851Model.HaltReason.NotDelegationIndicator));
        model.setSelfDelegate(regular, D1, false);
        assertEq(model.codeOf(regular), _vec("c5a_regularContract_halts", "finalCode"), "code unchanged");
    }

    function test_case5_otherHalts_emptyZeroStatic() public {
        (address s,,) = _setup(405);
        vm.expectRevert(abi.encodeWithSelector(SetSelfDelegate7851Model.Halt.selector,
            SetSelfDelegate7851Model.HaltReason.NotDelegationIndicator));
        model.setSelfDelegate(makeAddr("empty"), D1, false);
        vm.expectRevert(abi.encodeWithSelector(SetSelfDelegate7851Model.Halt.selector,
            SetSelfDelegate7851Model.HaltReason.ZeroDelegate));
        model.setSelfDelegate(s, address(0), false);
        vm.expectRevert(abi.encodeWithSelector(SetSelfDelegate7851Model.Halt.selector,
            SetSelfDelegate7851Model.HaltReason.StaticContext));
        model.setSelfDelegate(s, D1, true);
        model.endTopLevelFrame();
        assertEq(model.codeOf(s), _ind(0xef0100, D0), "halts leave the delegation untouched");
    }
}
