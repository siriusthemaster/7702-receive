// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "./Base.t.sol";
import {StealthSweepCore} from "../src/StealthSweepCore.sol";
import {PrivateReceive7702} from "../src/PrivateReceive7702.sol";

/// @dev ERC-20 test token with allowance-based transfers and no `permit` or `nonces` implementation.
contract AllowanceOnlyToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    fallback() external payable {}

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        return true;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        return true;
    }

    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        allowance[f][msg.sender] -= v;
        balanceOf[f] -= v;
        balanceOf[to] += v;
        return true;
    }
}

/// Tests for the fee basis of permit and allowance transfers.
/// @author Sirius (@siriusthemaster)
contract PermitFeeBasisTest is Base {
    PrivateReceive7702 delegateImpl;
    uint256 mainPk = 0xD15A;
    address main;
    address tokenOwner = makeAddr("token-owner");

    function setUp() public {
        _baseSetUp();
        delegateImpl = new PrivateReceive7702(address(drainImpl), address(registry));
        main = vm.addr(mainPk);
        vm.signAndAttachDelegation(address(delegateImpl), mainPk);
        vm.prank(main);
        PrivateReceive7702(payable(main)).setup(meta, 2000, address(0)); // maximum fee cap, any sponsor
    }

    function _acct() internal view returns (PrivateReceive7702) {
        return PrivateReceive7702(payable(main));
    }

    function _one(StealthSweepCore.PermitItem memory it) internal pure returns (StealthSweepCore.PermitItem[] memory p) {
        p = new StealthSweepCore.PermitItem[](1);
        p[0] = it;
    }

    function _invalidSignaturePermit(address owner, address token, uint256 value)
        internal
        view
        returns (StealthSweepCore.PermitItem memory)
    {
        return StealthSweepCore.PermitItem(owner, token, value, block.timestamp + 1 hours, 27, bytes32(uint256(1)), bytes32(uint256(2)));
    }

    /// An existing allowance is excluded from the fee basis when the signature is invalid.
    function test_invalidPermitSignatureExcludesExistingAllowanceFromFee() public {
        usdc.mint(tokenOwner, 1000e6);
        vm.prank(tokenOwner);
        usdc.approve(main, 1000e6);

        StealthSweepCore.PermitItem[] memory p = _one(_invalidSignaturePermit(tokenOwner, address(usdc), 1000e6));
        vm.prank(main);
        vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.FeeTooHigh.selector, 200e6, 0));
        _acct().batchSweep(_noDrains(), p, StealthSweepCore.Fee(address(usdc), 200e6));
        assertEq(usdc.balanceOf(sponsor), 0);
        assertEq(usdc.balanceOf(tokenOwner), 1000e6);
    }

    /// A token without ERC-2612 is excluded from the permit fee basis.
    function test_allowanceOnlyTokenIsExcludedFromFeeBasis() public {
        AllowanceOnlyToken token = new AllowanceOnlyToken();
        token.mint(tokenOwner, 10 ether);
        vm.prank(tokenOwner);
        token.approve(main, 10 ether);

        StealthSweepCore.PermitItem[] memory p = _one(_invalidSignaturePermit(tokenOwner, address(token), 10 ether));
        vm.prank(main);
        vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.FeeTooHigh.selector, 2 ether, 0));
        _acct().batchSweep(_noDrains(), p, StealthSweepCore.Fee(address(token), 2 ether));
        assertEq(token.balanceOf(sponsor), 0);
    }

    /// In a mixed batch, the signed sweep contributes to the fee basis.
    function test_mixedBatchFeeUsesEligibleInflow() public {
        uint256 pk = _stealthPk(95);
        _fundStealth(pk, 100e6, 0);
        StealthSweepCore.SweepItem[] memory d = new StealthSweepCore.SweepItem[](1);
        d[0] = _item(pk, main, false);
        usdc.mint(tokenOwner, 1000e6);
        vm.prank(tokenOwner);
        usdc.approve(main, 1000e6);
        StealthSweepCore.PermitItem[] memory p = _one(_invalidSignaturePermit(tokenOwner, address(usdc), 1000e6));

        vm.prank(main);
        vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.FeeTooHigh.selector, 20e6 + 1, 20e6));
        _acct().batchSweep(d, p, StealthSweepCore.Fee(address(usdc), 20e6 + 1));

        vm.prank(main);
        _acct().batchSweep(d, p, StealthSweepCore.Fee(address(usdc), 20e6)); // fee based on the signed sweep only
        // Permit batches are submitted by the account, so the fee returns to the account.
        assertEq(usdc.balanceOf(sponsor), 0);
        assertEq(usdc.balanceOf(main), 1100e6);
    }

    /// A valid permit executed in the same batch contributes to the fee basis.
    function test_validPermitContributesToFeeBasis() public {
        uint256 pk = _stealthPk(96);
        usdc.mint(vm.addr(pk), 50e6);
        StealthSweepCore.PermitItem[] memory p = _one(_permitItem(pk, main, 50e6));
        vm.prank(main);
        _acct().batchSweep(_noDrains(), p, StealthSweepCore.Fee(address(usdc), 10e6));
        assertEq(usdc.balanceOf(sponsor), 0);
        assertEq(usdc.balanceOf(main), 50e6);
    }

    /// A previously executed permit allows a fee-free transfer and is excluded from the fee basis.
    function test_previouslyExecutedPermitTransfersWithoutFee() public {
        uint256 pk = _stealthPk(97);
        address s = vm.addr(pk);
        usdc.mint(s, 50e6);
        StealthSweepCore.PermitItem memory it = _permitItem(pk, main, 50e6);
        usdc.permit(it.stealth, main, it.value, it.deadline, it.v, it.r, it.s); // execute the permit before the batch

        vm.prank(main);
        vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.FeeTooHigh.selector, 1e6, 0));
        _acct().batchSweep(_noDrains(), _one(it), StealthSweepCore.Fee(address(usdc), 1e6));

        vm.prank(main);
        _acct().batchSweep(_noDrains(), _one(it), StealthSweepCore.Fee(address(usdc), 0));
        assertEq(usdc.balanceOf(main), 50e6);
    }

    /// A permit item requires a token address with contract code.
    function test_permitTokenWithoutCodeReverts() public {
        address noCode = makeAddr("codeless-token");
        StealthSweepCore.PermitItem[] memory p = _one(_invalidSignaturePermit(tokenOwner, noCode, 1));
        vm.prank(main);
        vm.expectRevert(abi.encodeWithSelector(StealthSweepCore.PermitPullFailed.selector, noCode));
        _acct().batchSweep(_noDrains(), p, StealthSweepCore.Fee(address(0), 0));
    }
}
