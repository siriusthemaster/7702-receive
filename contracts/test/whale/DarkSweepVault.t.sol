// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {DarkSweepVault} from "../../src/whale/DarkSweepVault.sol";

contract MockERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "bal");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "bal");
        require(allowance[from][msg.sender] >= amount, "allow");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Non-standard USDT-like ERC-20 that returns void instead of bool.
contract VoidReturnERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external {
        allowance[msg.sender][spender] = amount;
    }

    function transfer(address to, uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "bal");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        require(balanceOf[from] >= amount, "bal");
        require(allowance[from][msg.sender] >= amount, "allow");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

contract ReentrantReceiver {
    DarkSweepVault public immutable vault;
    bool public attacked;

    constructor(DarkSweepVault _vault) {
        vault = _vault;
    }

    receive() external payable {
        if (!attacked) {
            attacked = true;
            vault.rescue(address(0), address(this), 0.1 ether);
        }
    }
}

contract DarkSweepVaultTest is Test {
    DarkSweepVault vault;
    MockERC20 usdc;
    VoidReturnERC20 usdt;

    address admin = makeAddr("admin");
    address relayer = makeAddr("relayer");
    address coldVault = makeAddr("coldVault");
    address unwhitelisted = makeAddr("unwhitelisted");
    address payer = makeAddr("payer");

    uint256 stealthPk = 0xA11CE;
    address stealth;

    function setUp() public {
        stealth = vm.addr(stealthPk);
        vault = new DarkSweepVault(admin);
        usdc = new MockERC20();
        usdt = new VoidReturnERC20();

        vm.prank(admin);
        vault.setWhitelistedVault(coldVault, true);

        vm.deal(payer, 100 ether);
        usdc.mint(payer, 1_000_000e6);
        usdt.mint(payer, 1_000_000e6);
    }

    function _signOrder(DarkSweepVault.SweepOrder memory order, uint256 pk)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        bytes32 digest = vault.hashSweepOrder(order);
        return vm.sign(pk, digest);
    }

    function test_depositAndRelayerDarkSweepEth() public {
        vm.prank(payer);
        vault.depositEthForStealth{value: 10 ether}(stealth, bytes32(uint256(1)));
        assertEq(vault.stealthBalances(stealth, address(0)), 10 ether);
        assertEq(vault.totalEthTracked(), 10 ether);

        DarkSweepVault.SweepOrder memory order = DarkSweepVault.SweepOrder({
            stealth: stealth,
            token: address(0),
            destination: coldVault,
            amount: 10 ether,
            maxRelayerFee: 0.05 ether,
            nonce: 0,
            deadline: block.timestamp + 1 hours,
            requireWhitelistedVault: true
        });
        (uint8 v, bytes32 r, bytes32 s) = _signOrder(order, stealthPk);

        vm.prank(relayer);
        vault.sweepViaRelayer(order, 0.02 ether, relayer, v, r, s);

        assertEq(coldVault.balance, 9.98 ether);
        assertEq(relayer.balance, 0.02 ether);
        assertEq(vault.stealthBalances(stealth, address(0)), 0);
        assertEq(vault.totalEthTracked(), 0);
        assertEq(vault.nonces(stealth), 1);
    }

    function test_preservesEip7702DelegatedEoaAndRejectsContract() public {
        // Set 23-byte EIP-7702 delegation designator 0xef0100 + 20-byte delegate
        bytes memory eip7702Code = abi.encodePacked(hex"ef0100", makeAddr("delegate7702"));
        vm.etch(stealth, eip7702Code);
        assertTrue(vault.isEoaOrDelegated7702(stealth));

        vm.prank(payer);
        vault.depositEthForStealth{value: 2 ether}(stealth, bytes32(uint256(2)));

        DarkSweepVault.SweepOrder memory order = DarkSweepVault.SweepOrder({
            stealth: stealth,
            token: address(0),
            destination: coldVault,
            amount: 2 ether,
            maxRelayerFee: 0.01 ether,
            nonce: 0,
            deadline: block.timestamp + 1 hours,
            requireWhitelistedVault: true
        });
        (uint8 v, bytes32 r, bytes32 s) = _signOrder(order, stealthPk);

        vm.prank(relayer);
        vault.sweepViaRelayer(order, 0.005 ether, relayer, v, r, s);
        assertEq(coldVault.balance, 1.995 ether);

        // Non-7702 contract bytecode must be rejected for ECDSA sweepViaRelayer
        address arbitraryContract = makeAddr("arbitraryContract");
        vm.etch(arbitraryContract, hex"6001600055");
        assertFalse(vault.isEoaOrDelegated7702(arbitraryContract));
    }

    function test_erc20StandardAndVoidReturnUsdt() public {
        // Standard ERC-20
        vm.startPrank(payer);
        usdc.approve(address(vault), 500_000e6);
        vault.depositErc20ForStealth(stealth, address(usdc), 500_000e6, bytes32(uint256(3)));
        // Void-return USDT-like ERC-20
        usdt.approve(address(vault), 250_000e6);
        vault.depositErc20ForStealth(stealth, address(usdt), 250_000e6, bytes32(uint256(4)));
        vm.stopPrank();

        assertEq(vault.stealthBalances(stealth, address(usdc)), 500_000e6);
        assertEq(vault.stealthBalances(stealth, address(usdt)), 250_000e6);

        // Sweep USDT via relayer
        DarkSweepVault.SweepOrder memory order = DarkSweepVault.SweepOrder({
            stealth: stealth,
            token: address(usdt),
            destination: coldVault,
            amount: 250_000e6,
            maxRelayerFee: 100e6,
            nonce: 0,
            deadline: block.timestamp + 1 hours,
            requireWhitelistedVault: true
        });
        (uint8 v, bytes32 r, bytes32 s) = _signOrder(order, stealthPk);

        vm.prank(relayer);
        vault.sweepViaRelayer(order, 50e6, relayer, v, r, s);
        assertEq(usdt.balanceOf(coldVault), 249_950e6);
        assertEq(usdt.balanceOf(relayer), 50e6);

        // Direct sweep USDC
        vm.prank(stealth);
        vault.sweepDirect(address(usdc), coldVault, 500_000e6);
        assertEq(usdc.balanceOf(coldVault), 500_000e6);
    }

    function test_rejectsNonContractToken() public {
        address eoa = makeAddr("notAToken");
        vm.prank(payer);
        vm.expectRevert(DarkSweepVault.TokenNotContract.selector);
        vault.depositErc20ForStealth(stealth, eoa, 100, bytes32(uint256(5)));
    }

    function test_dualFinishAndUnconditionalRescue() public {
        vm.prank(payer);
        vault.depositEthForStealth{value: 5 ether}(stealth, bytes32(uint256(6)));

        // Direct sweep works even to unwhitelisted destination
        vm.prank(stealth);
        vault.sweepDirect(address(0), unwhitelisted, 2 ether);
        assertEq(unwhitelisted.balance, 2 ether);

        // Rescue works unconditionally even if policyAdmin never whitelisted destination
        vm.prank(stealth);
        vault.rescue(address(0), unwhitelisted, 3 ether);
        assertEq(unwhitelisted.balance, 5 ether);
        assertEq(vault.totalEthTracked(), 0);
    }

    function test_revertsOnUnwhitelistedVaultAndReplayAndHighS() public {
        vm.prank(payer);
        vault.depositEthForStealth{value: 4 ether}(stealth, bytes32(uint256(7)));

        // Unwhitelisted vault when requireWhitelistedVault == true
        DarkSweepVault.SweepOrder memory badDest = DarkSweepVault.SweepOrder({
            stealth: stealth,
            token: address(0),
            destination: unwhitelisted,
            amount: 1 ether,
            maxRelayerFee: 0.01 ether,
            nonce: 0,
            deadline: block.timestamp + 1 hours,
            requireWhitelistedVault: true
        });
        (uint8 v0, bytes32 r0, bytes32 s0) = _signOrder(badDest, stealthPk);
        vm.expectRevert(DarkSweepVault.DestinationNotWhitelisted.selector);
        vault.sweepViaRelayer(badDest, 0, relayer, v0, r0, s0);

        // Valid sweep consumes nonce 0
        DarkSweepVault.SweepOrder memory good = DarkSweepVault.SweepOrder({
            stealth: stealth,
            token: address(0),
            destination: coldVault,
            amount: 1 ether,
            maxRelayerFee: 0.01 ether,
            nonce: 0,
            deadline: block.timestamp + 1 hours,
            requireWhitelistedVault: true
        });
        (uint8 v1, bytes32 r1, bytes32 s1) = _signOrder(good, stealthPk);
        vault.sweepViaRelayer(good, 0, relayer, v1, r1, s1);

        // Replay must revert
        vm.expectRevert(DarkSweepVault.InvalidNonce.selector);
        vault.sweepViaRelayer(good, 0, relayer, v1, r1, s1);

        // High-s malleability must revert
        DarkSweepVault.SweepOrder memory next = DarkSweepVault.SweepOrder({
            stealth: stealth,
            token: address(0),
            destination: coldVault,
            amount: 1 ether,
            maxRelayerFee: 0.01 ether,
            nonce: 1,
            deadline: block.timestamp + 1 hours,
            requireWhitelistedVault: true
        });
        (uint8 v2, bytes32 r2, bytes32 s2) = _signOrder(next, stealthPk);
        uint256 secpN = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes32 highS = bytes32(secpN - uint256(s2));
        uint8 flippedV = v2 == 27 ? 28 : 27;
        vm.expectRevert(DarkSweepVault.InvalidSignature.selector);
        vault.sweepViaRelayer(next, 0, relayer, flippedV, r2, highS);
    }

    function test_domainSeparatorUpdatesOnChainFork() public {
        bytes32 sep1 = vault.DOMAIN_SEPARATOR();
        vm.chainId(vm.getChainId() + 1);
        bytes32 sep2 = vault.DOMAIN_SEPARATOR();
        assertTrue(sep1 != sep2);
    }

    function test_reentrancyBlockedOnRescue() public {
        ReentrantReceiver attacker = new ReentrantReceiver(vault);
        vm.prank(payer);
        vault.depositEthForStealth{value: 1 ether}(address(attacker), bytes32(uint256(8)));

        vm.prank(address(attacker));
        vm.expectRevert(DarkSweepVault.EthTransferFailed.selector);
        vault.rescue(address(0), address(attacker), 0.5 ether);
    }

    function testFuzz_depositAndRelayerSweep(uint96 depositAmt, uint96 feeAmt) public {
        vm.assume(depositAmt > 0);
        feeAmt = uint96(bound(feeAmt, 0, depositAmt));

        vm.deal(payer, uint256(depositAmt));
        vm.prank(payer);
        vault.depositEthForStealth{value: depositAmt}(stealth, bytes32(uint256(9)));

        DarkSweepVault.SweepOrder memory order = DarkSweepVault.SweepOrder({
            stealth: stealth,
            token: address(0),
            destination: coldVault,
            amount: depositAmt,
            maxRelayerFee: feeAmt,
            nonce: vault.nonces(stealth),
            deadline: block.timestamp + 1 hours,
            requireWhitelistedVault: true
        });
        (uint8 v, bytes32 r, bytes32 s) = _signOrder(order, stealthPk);

        uint256 beforeCold = coldVault.balance;
        uint256 beforeRelayer = relayer.balance;

        vm.prank(relayer);
        vault.sweepViaRelayer(order, feeAmt, relayer, v, r, s);

        assertEq(coldVault.balance - beforeCold, uint256(depositAmt) - uint256(feeAmt));
        assertEq(relayer.balance - beforeRelayer, uint256(feeAmt));
        assertEq(vault.totalEthTracked(), 0);
    }
}
