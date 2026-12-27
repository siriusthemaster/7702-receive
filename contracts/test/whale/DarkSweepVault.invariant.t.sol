// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {DarkSweepVault} from "../../src/whale/DarkSweepVault.sol";

contract DarkSweepHandler is Test {
    DarkSweepVault public immutable vault;
    address[] public stealths;
    address public immutable dest;

    constructor(DarkSweepVault _vault, address _dest) {
        vault = _vault;
        dest = _dest;
        stealths.push(address(0x5001));
        stealths.push(address(0x5002));
        stealths.push(address(0x5003));
    }

    function depositEth(uint256 idxSeed, uint96 amount) external {
        amount = uint96(bound(amount, 1, 5 ether));
        address s = stealths[idxSeed % stealths.length];
        vm.deal(address(this), amount);
        vault.depositEthForStealth{value: amount}(s, bytes32(idxSeed));
    }

    function directSweep(uint256 idxSeed, uint96 amount) external {
        address s = stealths[idxSeed % stealths.length];
        uint256 bal = vault.stealthBalances(s, address(0));
        if (bal == 0) return;
        uint256 amt = bound(amount, 1, bal);
        vm.prank(s);
        vault.sweepDirect(address(0), dest, amt);
    }

    function rescue(uint256 idxSeed, uint96 amount) external {
        address s = stealths[idxSeed % stealths.length];
        uint256 bal = vault.stealthBalances(s, address(0));
        if (bal == 0) return;
        uint256 amt = bound(amount, 1, bal);
        vm.prank(s);
        vault.rescue(address(0), dest, amt);
    }

    function sumStealthEth() external view returns (uint256 total) {
        for (uint256 i = 0; i < stealths.length; i++) {
            total += vault.stealthBalances(stealths[i], address(0));
        }
    }
}

contract DarkSweepVaultInvariantTest is Test {
    DarkSweepVault vault;
    DarkSweepHandler handler;

    function setUp() public {
        vault = new DarkSweepVault(address(0xA11CE));
        handler = new DarkSweepHandler(vault, address(0xC01D));
        targetContract(address(handler));
    }

    function invariant_ethSolvencyAndExactAccounting() public view {
        uint256 tracked = vault.totalEthTracked();
        assertEq(tracked, handler.sumStealthEth());
        assertGe(address(vault).balance, tracked);
    }
}
