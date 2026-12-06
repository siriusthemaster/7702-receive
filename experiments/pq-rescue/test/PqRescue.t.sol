// SPDX-License-Identifier: MIT
pragma solidity =0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {PqRescueFactory, PqRescueVault, QuantumCanary, ISlhVerifier, IPQRecoveryRegistry} from "../src/PqRescue.sol";

interface IERC8810 is IPQRecoveryRegistry {
    function register(uint8 alg, bytes32 commitment, bytes32 rotationHash) external;
}

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

interface IERC5564Announcer {
    event Announcement(
        uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata
    );

    function announce(uint256 schemeId, address stealthAddress, bytes memory ephemeralPubKey, bytes memory metadata) external;
}

/// End to end on a local Sepolia fork: ERC-8441 scheme 3 payment of ETH and USDC to a PQ rescue vault, then a sweep
/// by the holder of only the PQ (SLH-DSA) key committed in ERC-8810, plus the attacker cases.
/// Keys: a PUBLIC test seed (script/fixture.ts) and forge's throwaway addresses. Nothing leaves the fork.
contract PqRescueTest is Test {
    address constant REGISTRY = 0x0000000000002128fD14004c9f5EA831e93f2022; // ERC-8810, mainnet
    bytes32 constant REGISTRY_CODEHASH = 0x7f1f76240688d5064125d2a3601cd0e23e1296ca2703394140729d6929bbc59d;
    address constant ANNOUNCER = 0x55649E01B5Df198D18D95b5cc5051630cfD45564; // ERC-5564, same on Sepolia
    address constant USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238; // Circle USDC on Sepolia
    uint8 constant ALG = 0x51;

    IERC8810 reg = IERC8810(REGISTRY);
    PqRescueFactory factory;
    QuantumCanary canary;
    ISlhVerifier verifier;

    address R;
    address E;
    uint256 eKey;
    bytes32 blind;
    bytes32 slhSeed;
    bytes slhPk;
    bytes32 commitment;
    bytes32 rotationHash;
    bytes epk;
    uint8 viewTag;

    address vault; // V
    address safe = makeAddr("recipient-safe-destination");
    address[] tokens;

    function setUp() public {
        string memory mainnet = vm.envOr("MAINNET_RPC_URL", string("https://ethereum-rpc.publicnode.com"));
        string memory sepolia = vm.envOr("SEPOLIA_RPC_URL", string("https://ethereum-sepolia-rpc.publicnode.com"));

        // ERC-8810 is not on Sepolia yet: read its mainnet runtime (read-only) and place it at the same address.
        vm.createSelectFork(mainnet);
        bytes memory code = REGISTRY.code;
        assertEq(keccak256(code), REGISTRY_CODEHASH, "registry code hash");
        vm.createSelectFork(sepolia);
        assertEq(REGISTRY.code.length, 0, "registry already on Sepolia: drop the etch");
        vm.etch(REGISTRY, code);

        verifier = ISlhVerifier(deployCode("GlauxSlhVerifier.sol:GlauxSlhVerifier"));
        canary = new QuantumCanary();
        factory = new PqRescueFactory(verifier, reg, canary);

        _loadFixture();
        tokens.push(USDC);

        // 1. Recipient R commits its PQ key in ERC-8810 while secp256k1 is safe (key-authorized, from the EOA).
        vm.prank(R, R);
        reg.register(ALG, commitment, rotationHash);
        assertEq(reg.entryOf(R).commitment, commitment);
        vm.warp(block.timestamp + 30 days);

        // 2. Sender: scheme 3 payment, pays V instead of E, standard ERC-5564 announcement of E.
        address sender = makeAddr("sender");
        vm.deal(sender, 2 ether);
        deal(USDC, sender, 250e6);
        vault = factory.vaultOf(E, factory.bindOf(R, blind));
        vm.startPrank(sender);
        (bool ok,) = vault.call{value: 1 ether}("");
        assertTrue(ok);
        assertTrue(IERC20(USDC).transfer(vault, 100e6));
        IERC5564Announcer(ANNOUNCER).announce(3, E, epk, abi.encodePacked(viewTag));
        vm.stopPrank();
        assertEq(vault.code.length, 0, "V is counterfactual until the first sweep");
        console.log("fork block", block.number);
    }

    // ------------------------------------------------------------------ happy paths

    function test_pqRescue_holderOfOnlyPqKeySweepsEthAndUsdc() public {
        _break();
        uint256 g = gasleft();
        PqRescueVault v = factory.deploy(E, factory.bindOf(R, blind));
        uint256 gDeploy = g - gasleft();
        assertEq(address(v), vault);

        bytes memory sig = _slhSign(slhSeed, v.intent(payable(safe), tokens, 0));
        assertEq(sig.length, 7856);
        g = gasleft();
        v.pqSweep(R, blind, slhPk, payable(safe), tokens, sig);
        uint256 gSweep = g - gasleft();

        assertEq(safe.balance, 1 ether);
        assertEq(IERC20(USDC).balanceOf(safe), 100e6);
        assertEq(vault.balance, 0);
        assertEq(IERC20(USDC).balanceOf(vault), 0);
        console.log("gas deploy+init vault (clone)", gDeploy);
        console.log("gas pqSweep ETH+USDC (exec, excl. 21k and calldata)", gSweep);
        bytes memory cd = abi.encodeCall(v.pqSweep, (R, blind, slhPk, payable(safe), tokens, sig));
        uint256 z;
        for (uint256 i; i < cd.length; ++i) if (cd[i] == 0) ++z;
        console.log("pqSweep calldata bytes", cd.length);
        console.log("pqSweep calldata gas (EIP-2028)", 4 * z + 16 * (cd.length - z));
        console.log("pqSweep EIP-7623 floor incl 21000", 21000 + 10 * (z + 4 * (cd.length - z)));
    }

    function test_ecdsaSweep_baselineBeforeBreak() public {
        PqRescueVault v = factory.deploy(E, factory.bindOf(R, blind));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(eKey, v.intent(payable(safe), tokens, 0));
        uint256 g = gasleft();
        v.ecdsaSweep(payable(safe), tokens, vv, r, s);
        console.log("gas ecdsaSweep ETH+USDC (exec)", g - gasleft());
        assertEq(safe.balance, 1 ether);
        assertEq(IERC20(USDC).balanceOf(safe), 100e6);
    }

    // ------------------------------------------------------------------ attacker has E's secp256k1 key, no PQ key

    function test_attacker_ownPqKey_rejected() public {
        _break();
        address attacker = makeAddr("attacker");
        bytes32 attackerSeed = keccak256("attacker slh seed");
        bytes memory attackerPk = _slhPk(attackerSeed);
        PqRescueVault v = factory.deploy(E, factory.bindOf(R, blind));
        bytes memory sig = _slhSign(attackerSeed, v.intent(payable(attacker), tokens, 0));

        vm.expectRevert(PqRescueVault.BadKey.selector);
        v.pqSweep(R, blind, attackerPk, payable(attacker), tokens, sig);

        // The classical path is closed after the break, even with E's real key.
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(eKey, v.intent(payable(attacker), tokens, 0));
        vm.expectRevert(PqRescueVault.EcdsaDisabled.selector);
        v.ecdsaSweep(payable(attacker), tokens, vv, r, s);
        assertEq(vault.balance, 1 ether);
    }

    function test_attacker_rebindToOwnEntry_getsEmptyVault() public {
        address attacker = makeAddr("attacker");
        bytes32 attackerSeed = keccak256("attacker slh seed");
        bytes memory attackerPk = _slhPk(attackerSeed);
        // The attacker registers its own PQ key under its own account, well before the break.
        vm.prank(attacker, attacker);
        reg.register(ALG, keccak256(abi.encodePacked(ALG, attackerPk)), bytes32(0));
        vm.warp(block.timestamp + 1 days);
        _break();

        // Pointing V at the attacker's entry fails the binding check.
        PqRescueVault v = factory.deploy(E, factory.bindOf(R, blind));
        bytes memory sig = _slhSign(attackerSeed, v.intent(payable(attacker), tokens, 0));
        vm.expectRevert(PqRescueVault.BadBinding.selector);
        v.pqSweep(attacker, bytes32(0), attackerPk, payable(attacker), tokens, sig);

        // Binding E to the attacker's entry is a different address, and the payment is not there.
        address other = factory.vaultOf(E, factory.bindOf(attacker, bytes32(0)));
        assertTrue(other != vault);
        assertEq(other.balance, 0);
        assertEq(vault.balance, 1 ether);
    }

    function test_attacker_withRecipientEcdsaKey_cannotReplaceEntry() public {
        _break();
        bytes32 attackerSeed = keccak256("attacker slh seed");
        bytes memory attackerPk = _slhPk(attackerSeed);
        // Forged as R (secp256k1 broken): ERC-8810 records a contest but keeps the original commitment.
        vm.prank(R, R);
        reg.register(ALG, keccak256(abi.encodePacked(ALG, attackerPk)), bytes32(0));
        IPQRecoveryRegistry.Entry memory e = reg.entryOf(R);
        assertEq(e.commitment, commitment);
        assertGt(e.contestedAt, 0);

        PqRescueVault v = factory.deploy(E, factory.bindOf(R, blind));
        bytes memory sig = _slhSign(attackerSeed, v.intent(payable(makeAddr("attacker")), tokens, 0));
        vm.expectRevert(PqRescueVault.BadKey.selector);
        v.pqSweep(R, blind, attackerPk, payable(makeAddr("attacker")), tokens, sig);

        // The honest PQ holder still rescues.
        sig = _slhSign(slhSeed, v.intent(payable(safe), tokens, 0));
        v.pqSweep(R, blind, slhPk, payable(safe), tokens, sig);
        assertEq(safe.balance, 1 ether);
    }

    function test_entryRegisteredAfterBreak_rejected() public {
        // R2 never registered. After the break an attacker writes R2's first entry with its own key.
        address r2 = makeAddr("late-recipient");
        bytes32 seed2 = keccak256("late slh seed");
        bytes memory pk2 = _slhPk(seed2);
        address v2 = factory.vaultOf(E, factory.bindOf(r2, blind));
        vm.deal(v2, 1 ether);
        _break();
        vm.warp(block.timestamp + 1);
        vm.prank(r2, r2);
        reg.register(ALG, keccak256(abi.encodePacked(ALG, pk2)), bytes32(0));
        PqRescueVault v = factory.deploy(E, factory.bindOf(r2, blind));
        bytes memory sig = _slhSign(seed2, v.intent(payable(safe), new address[](0), 0));
        vm.expectRevert(PqRescueVault.RegisteredTooLate.selector);
        v.pqSweep(r2, blind, pk2, payable(safe), new address[](0), sig);
    }

    function test_pqSignature_boundToDestination_andNotReplayable() public {
        _break();
        PqRescueVault v = factory.deploy(E, factory.bindOf(R, blind));
        bytes memory sig = _slhSign(slhSeed, v.intent(payable(safe), tokens, 0));
        // A relayer or front-runner cannot redirect it.
        vm.expectRevert(PqRescueVault.BadSignature.selector);
        v.pqSweep(R, blind, slhPk, payable(makeAddr("frontrunner")), tokens, sig);
        v.pqSweep(R, blind, slhPk, payable(safe), tokens, sig);
        // Replay with the used nonce.
        vm.expectRevert(PqRescueVault.BadSignature.selector);
        v.pqSweep(R, blind, slhPk, payable(safe), tokens, sig);
    }

    function test_vaultInitOnlyByFactory_andDeployIsIdempotent() public {
        PqRescueVault v = factory.deploy(E, factory.bindOf(R, blind));
        vm.expectRevert(PqRescueVault.NotFactory.selector);
        v.init(address(0xbad), bytes32(uint256(1)));
        assertEq(address(factory.deploy(E, factory.bindOf(R, blind))), address(v));
        assertEq(v.stealth(), E);
    }

    function test_canary_numsHasNoKnownKey_andRejectsForgery() public {
        assertTrue(canary.NUMS() != address(0));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(eKey, canary.tripDigest());
        vm.expectRevert(bytes("not a break"));
        canary.trip(vv, r, s);
        assertEq(canary.trippedAt(), 0);
        console.log("canary NUMS address", canary.NUMS());
    }

    // ------------------------------------------------------------------ helpers

    /// Simulates a public break: in reality someone signs for the NUMS address. trippedAt is storage slot 0.
    function _break() internal {
        vm.store(address(canary), bytes32(uint256(0)), bytes32(uint256(block.timestamp)));
        assertGt(canary.trippedAt(), 0);
        vm.warp(block.timestamp + 1);
    }

    function _loadFixture() internal {
        string[] memory cmd = new string[](2);
        cmd[0] = "node";
        cmd[1] = "script/fixture.ts";
        string memory j = string(vm.ffi(cmd));
        R = vm.parseJsonAddress(j, ".recipient");
        E = vm.parseJsonAddress(j, ".stealth");
        eKey = vm.parseJsonUint(j, ".stealthKey");
        blind = vm.parseJsonBytes32(j, ".blind");
        slhSeed = vm.parseJsonBytes32(j, ".slhSeed");
        slhPk = vm.parseJsonBytes(j, ".slhPk");
        commitment = vm.parseJsonBytes32(j, ".commitment");
        rotationHash = vm.parseJsonBytes32(j, ".rotationHash");
        epk = vm.parseJsonBytes(j, ".ephemeralPubKey");
        viewTag = uint8(vm.parseJsonUint(j, ".viewTag"));
        assertEq(vm.addr(eKey), E, "one-time key matches the scheme 3 stealth address");
        assertEq(epk.length, 1121);
        assertEq(keccak256(abi.encodePacked(ALG, slhPk)), commitment, "erc8441-ts commitment == keccak(alg||pk)");
    }

    function _py() internal view returns (string memory) {
        return vm.envOr("SLH_PY", string("python3"));
    }

    function _slhPk(bytes32 seed) internal returns (bytes memory) {
        string[] memory cmd = new string[](4);
        (cmd[0], cmd[1], cmd[2], cmd[3]) = (_py(), "script/slh.py", "pk", vm.toString(seed));
        return vm.ffi(cmd);
    }

    function _slhSign(bytes32 seed, bytes32 m) internal returns (bytes memory) {
        string[] memory cmd = new string[](5);
        (cmd[0], cmd[1], cmd[2], cmd[3], cmd[4]) = (_py(), "script/slh.py", "sign", vm.toString(seed), vm.toString(m));
        return vm.ffi(cmd);
    }
}
