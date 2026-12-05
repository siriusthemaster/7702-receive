// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {Base} from "../Base.t.sol";
import {StealthSweepAccount} from "../../src/aa/StealthSweepAccount.sol";
import {SweepPaymaster} from "../../src/aa/SweepPaymaster.sol";
import {PrivacyPoolsSink, PPForwarder} from "../../src/sinks/PrivacyPoolsSink.sol";
import {ProofLib} from "../../lib/pp/src/contracts/lib/ProofLib.sol";
import {EntryPoint} from "account-abstraction/core/EntryPoint.sol";
import {IEntryPoint as IEP4337} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";

import {Entrypoint} from "contracts/Entrypoint.sol";
import {PrivacyPoolSimple} from "contracts/implementations/PrivacyPoolSimple.sol";
import {PrivacyPoolComplex} from "contracts/implementations/PrivacyPoolComplex.sol";
import {WithdrawalVerifier} from "contracts/verifiers/WithdrawalVerifier.sol";
import {CommitmentVerifier} from "contracts/verifiers/CommitmentVerifier.sol";
import {IPrivacyPool} from "interfaces/IPrivacyPool.sol";
import {IEntrypoint} from "interfaces/IEntrypoint.sol";
import {IERC20} from "@oz/interfaces/IERC20.sol";
import {ERC1967Proxy} from "@oz/proxy/ERC1967/ERC1967Proxy.sol";
import {PoseidonT2} from "poseidon-solidity/PoseidonT2.sol";
import {PoseidonT3} from "poseidon-solidity/PoseidonT3.sol";
import {PoseidonT4} from "poseidon-solidity/PoseidonT4.sol";

/// No verifier stub: production WithdrawalVerifier / CommitmentVerifier (Privacy Pools final trusted-setup
/// keys) behind the real Entrypoint and pools. Groth16 proofs are made with snarkjs through the 0xbow core SDK
/// (`withdraw.wasm` + `withdraw.zkey`, `commitment` circuit) by the privacy-pools helper scripts, over ffi.
/// Flow: one-time stealth EOA (7702 -> StealthSweepAccount) exits through EntryPoint v0.8 with SweepPaymaster
/// into the PrivacyPoolsSink clone; the note is then withdrawn to a fresh address with a real proof, or
/// ragequit back to the recovery key with a real commitment proof.
/// Needs `--ffi` and the local privacy-pools checkout (PP_HELPERS, default below).
contract RealProofTest is Base {
    uint256 constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    address constant NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
    string constant CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    bytes20 constant MARKER = bytes20(bytes2(0x7702));

    Entrypoint entry;
    PrivacyPoolSimple ethPool;
    PrivacyPoolComplex tokPool;
    WithdrawalVerifier wv;
    CommitmentVerifier cv;
    PrivacyPoolsSink sink;
    EntryPoint ep;
    StealthSweepAccount acct;
    SweepPaymaster pm;
    address bundler = makeAddr("bundler");
    string helpers;

    uint256[] stateLeaves;
    uint256[] aspLeaves;

    struct Note {
        uint256 nullifier;
        uint256 secret;
        uint256 precommitment;
        uint256 commitment;
        uint256 label;
        uint256 value;
    }

    function setUp() public {
        _baseSetUp();
        helpers = vm.envOr("PP_HELPERS", string("/workspace/vit/privacy-pools/packages/contracts/test/helper"));
        if (!vm.exists(string.concat(helpers, "/WithdrawalProofGenerator.mjs"))) vm.skip(true);
        wv = new WithdrawalVerifier();
        cv = new CommitmentVerifier();
        entry = Entrypoint(
            payable(address(new ERC1967Proxy(address(new Entrypoint()), abi.encodeCall(Entrypoint.initialize, (address(this), address(this))))))
        );
        ethPool = new PrivacyPoolSimple(address(entry), address(wv), address(cv));
        tokPool = new PrivacyPoolComplex(address(entry), address(wv), address(cv), address(usdc));
        entry.registerPool(IERC20(NATIVE), ethPool, 1, 100, 500);
        entry.registerPool(IERC20(address(usdc)), tokPool, 1, 100, 500);
        sink = new PrivacyPoolsSink(address(entry));

        ep = new EntryPoint();
        acct = new StealthSweepAccount(address(ep));
        pm = new SweepPaymaster(
            IEP4337(address(ep)),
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
        pm.deposit{value: 1 ether}();
    }

    // ------------------------------------------------------------------ helpers

    function _note(string memory seed) internal pure returns (Note memory n) {
        n.nullifier = uint256(keccak256(bytes(string.concat(seed, "-nullifier")))) % FIELD;
        n.secret = uint256(keccak256(bytes(string.concat(seed, "-secret")))) % FIELD;
        n.precommitment = PoseidonT3.hash([n.nullifier, n.secret]);
    }

    /// @dev Stealth payment of `amt` USDC exits gaslessly (paymaster) into the pool under `n.precommitment`.
    function _exitIntoPool(uint256 pk, uint256 amt, uint256 fee, Note memory n) internal returns (uint256 gasUsed) {
        address s = vm.addr(pk);
        usdc.mint(s, amt);
        vm.signAndAttachDelegation(address(acct), pk);

        StealthSweepAccount.Exit memory e;
        e.sinkParams = abi.encode(n.precommitment, s); // recovery = the one-time stealth address
        e.to = sink.sinkAddress(e.sinkParams);
        e.sink = address(sink);
        e.tokens = _tokens1();
        e.reserveToken = address(usdc);
        e.reserveFor = address(pm);
        e.reserveAmount = fee;

        PackedUserOperation memory op;
        op.sender = s;
        op.nonce = ep.getNonce(s, 0);
        op.initCode = abi.encodePacked(MARKER);
        op.callData = abi.encodeCall(StealthSweepAccount.exit, (e));
        op.accountGasLimits = bytes32(uint256(300_000) << 128 | uint256(1_200_000));
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32(uint256(1 gwei) << 128 | uint256(2 gwei));
        op.paymasterAndData = abi.encodePacked(address(pm), uint128(200_000), uint128(100_000), address(usdc), fee, uint48(0), uint48(0));
        (uint8 v, bytes32 r, bytes32 ss) = vm.sign(pk, ep.getUserOpHash(op));
        op.signature = abi.encodePacked(r, ss, v);

        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.recordLogs();
        vm.prank(bundler, bundler);
        uint256 g = gasleft();
        ep.handleOps(ops, payable(bundler));
        gasUsed = g - gasleft();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(tokPool) && logs[i].topics[0] == IPrivacyPool.Deposited.selector) {
                assertEq(address(uint160(uint256(logs[i].topics[1]))), e.to, "depositor is the clone");
                (n.commitment, n.label, n.value,) = abi.decode(logs[i].data, (uint256, uint256, uint256, uint256));
            }
        }
        assertGt(n.commitment, 0, "deposited");
        assertEq(n.commitment, PoseidonT4.hash([n.value, n.label, n.precommitment]), "commitment from the wallet's own note");
        stateLeaves.push(n.commitment);
        aspLeaves.push(n.label);
    }

    function _merkle(uint256[] storage leaves, uint256 leaf) internal returns (bytes memory) {
        string[] memory a = new string[](leaves.length + 3);
        a[0] = "node";
        a[1] = string.concat(helpers, "/MerkleProofGenerator.mjs");
        a[2] = vm.toString(leaf);
        for (uint256 i; i < leaves.length; ++i) a[i + 3] = vm.toString(leaves[i]);
        bytes memory out = vm.ffi(a);
        require(out.length != 0, "merkle proof generation failed");
        return out;
    }

    function _depth(uint256 n) internal pure returns (uint256 d) {
        while ((uint256(1) << d) < n) ++d;
    }

    function _withdrawProof(Note memory n, uint256 withdrawn, uint256 ctx, string memory seed)
        internal
        returns (ProofLib.WithdrawProof memory p)
    {
        bytes memory sp = _merkle(stateLeaves, n.commitment);
        bytes memory ap = _merkle(aspLeaves, n.label);
        (uint256 aspRoot,,) = abi.decode(ap, (uint256, uint256, uint256[]));
        entry.updateRoot(aspRoot, CID); // this test is the ASP postman
        string[] memory a = new string[](14);
        a[0] = "node";
        a[1] = string.concat(helpers, "/WithdrawalProofGenerator.mjs");
        a[2] = vm.toString(n.value);
        a[3] = vm.toString(n.label);
        a[4] = vm.toString(n.nullifier);
        a[5] = vm.toString(n.secret);
        a[6] = vm.toString(uint256(keccak256(bytes(string.concat(seed, "-new-nullifier")))) % FIELD);
        a[7] = vm.toString(uint256(keccak256(bytes(string.concat(seed, "-new-secret")))) % FIELD);
        a[8] = vm.toString(withdrawn);
        a[9] = vm.toString(ctx);
        a[10] = vm.toString(sp);
        a[11] = vm.toString(_depth(stateLeaves.length));
        a[12] = vm.toString(ap);
        a[13] = vm.toString(_depth(aspLeaves.length));
        bytes memory out = vm.ffi(a);
        require(out.length != 0, "withdrawal proof generation failed");
        p = abi.decode(out, (ProofLib.WithdrawProof));
    }

    // ------------------------------------------------------------------ tests

    function test_realProof_gaslessExitIntoPoolThenWithdrawToFreshAddress() public {
        Note memory n = _note("rp-1");
        uint256 g = _exitIntoPool(_stealthPk(9001), 100e6, 0.5e6, n);
        emit log_named_uint("handleOps gas: 7702 stealth exit via paymaster into real USDC pool", g);
        assertEq(n.value, 99.5e6 - 99.5e6 / 100, "after paymaster fee and 1% vetting fee");
        assertEq(tokPool.currentRoot(), abi.decode(_merkle(stateLeaves, n.commitment), (uint256)), "shadow state root");

        address fresh = makeAddr("fresh-withdraw-address");
        IPrivacyPool.Withdrawal memory w = IPrivacyPool.Withdrawal({
            processooor: address(entry),
            data: abi.encode(IEntrypoint.RelayData({recipient: fresh, feeRecipient: sponsor, relayFeeBPS: 100}))
        });
        uint256 ctx = uint256(keccak256(abi.encode(w, tokPool.SCOPE()))) % FIELD;
        uint256 withdrawn = 50e6;
        ProofLib.WithdrawProof memory p = _withdrawProof(n, withdrawn, ctx, "rp-1");

        // public signals come from the circuit, and the production verifier accepts them
        assertEq(p.pubSignals[1], PoseidonT2.hash([n.nullifier]), "nullifier hash");
        assertEq(p.pubSignals[2], withdrawn);
        assertEq(p.pubSignals[3], tokPool.currentRoot());
        assertEq(p.pubSignals[5], entry.latestRoot());
        assertEq(p.pubSignals[7], ctx, "context binds recipient and relay fee");
        assertTrue(wv.verifyProof(p.pA, p.pB, p.pC, p.pubSignals), "production Groth16 verifier");

        // tampered proof is refused by the real verifier
        ProofLib.WithdrawProof memory bad = abi.decode(abi.encode(p), (ProofLib.WithdrawProof)); // deep copy
        bad.pA[0] = p.pA[0] ^ 1;
        uint256 scope = tokPool.SCOPE();
        vm.expectRevert();
        entry.relay{gas: 3_000_000}(w, bad, scope);

        uint256 g2 = gasleft();
        entry.relay(w, p, scope);
        emit log_named_uint("Entrypoint.relay gas with real Groth16 verification", g2 - gasleft());
        assertEq(usdc.balanceOf(fresh), withdrawn - withdrawn / 100, "fresh address got the withdrawal minus relay fee");

        // the nullifier is spent: the same proof cannot be replayed
        vm.expectRevert();
        entry.relay(w, p, scope);
    }

    function test_realProof_ragequitBackToRecoveryKey() public {
        uint256 pk = _stealthPk(9002);
        Note memory n = _note("rp-2");
        _exitIntoPool(pk, 40e6, 0.5e6, n);
        address fwd = sink.sinkAddress(abi.encode(n.precommitment, vm.addr(pk)));

        string[] memory a = new string[](6);
        a[0] = "node";
        a[1] = string.concat(helpers, "/RagequitProofGenerator.mjs");
        a[2] = vm.toString(n.value);
        a[3] = vm.toString(n.label);
        a[4] = vm.toString(n.nullifier);
        a[5] = vm.toString(n.secret);
        bytes memory out = vm.ffi(a);
        require(out.length != 0, "ragequit proof generation failed");
        ProofLib.RagequitProof memory p = abi.decode(out, (ProofLib.RagequitProof));
        assertEq(p.pubSignals[0], n.commitment);
        assertTrue(cv.verifyProof(p.pA, p.pB, p.pC, p.pubSignals), "production commitment verifier");

        vm.prank(sponsor);
        vm.expectRevert(PPForwarder.OnlyRecovery.selector);
        PPForwarder(payable(fwd)).ragequit(address(tokPool), p);

        vm.prank(vm.addr(pk));
        PPForwarder(payable(fwd)).ragequit(address(tokPool), p);
        assertEq(usdc.balanceOf(vm.addr(pk)), n.value, "ragequit pays the recovery key");
    }
}
