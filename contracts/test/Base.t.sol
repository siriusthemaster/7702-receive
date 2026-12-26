// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {StealthSweep7702} from "../src/vendor/StealthSweep7702.sol";
import {StealthSweepCore} from "../src/StealthSweepCore.sol";
import {ERC6538Registry} from "./mocks/ERC6538Registry.sol";
import {MockERC20Permit} from "./mocks/MockERC20Permit.sol";

abstract contract Base is Test {
    StealthSweep7702 drainImpl;
    ERC6538Registry registry;
    MockERC20Permit usdc;
    MockERC20Permit dai;
    address sponsor = makeAddr("sponsor");
    bytes meta = abi.encodePacked(hex"02", keccak256("spend"), hex"03", keccak256("view"));

    function _baseSetUp() internal {
        drainImpl = new StealthSweep7702();
        registry = new ERC6538Registry();
        usdc = new MockERC20Permit("USD Coin", "USDC");
        dai = new MockERC20Permit("Dai", "DAI");
        vm.deal(sponsor, 1 ether);
    }

    function _deployPinnedSweepImpl() internal returns (StealthSweep7702) {
        return StealthSweep7702(payable(vm.deployCode("out/StealthSweep7702.sol/StealthSweep7702.json")));
    }

    function _stealthPk(uint256 i) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode("one-time stealth", i))) % (type(uint128).max) + 1;
    }

    /// @dev Fund a one-time stealth EOA and delegate it to the drain implementation.
    function _fundStealth(uint256 pk, uint256 usdcAmt, uint256 ethAmt) internal returns (address s) {
        s = vm.addr(pk);
        usdc.mint(s, usdcAmt);
        vm.deal(s, ethAmt);
        vm.signAndAttachDelegation(address(drainImpl), pk);
    }

    function _tokens1() internal view returns (address[] memory t) {
        t = new address[](1);
        t[0] = address(usdc);
    }

    function _sweep(address stealth, address to, address[] memory tokens, bool eth, uint256 deadline)
        internal
        view
        returns (StealthSweep7702.Sweep memory sw)
    {
        sw = StealthSweep7702.Sweep({
            to: to,
            tokens: tokens,
            sweepEth: eth,
            feeToken: address(0),
            fee: 0,
            feeRecipient: address(0),
            nonce: StealthSweep7702(payable(stealth)).sweepNonce(),
            deadline: deadline
        });
    }

    function _sign(uint256 pk, StealthSweep7702.Sweep memory sw) internal view returns (bytes memory) {
        bytes32 digest = StealthSweep7702(payable(vm.addr(pk))).sweepDigest(sw);
        (uint8 v, bytes32 r, bytes32 ss) = vm.sign(pk, digest);
        return abi.encodePacked(r, ss, v);
    }

    function _item(uint256 pk, address to, bool eth) internal view returns (StealthSweepCore.SweepItem memory d) {
        address s = vm.addr(pk);
        StealthSweep7702.Sweep memory sw = _sweep(s, to, _tokens1(), eth, block.timestamp + 1 hours);
        d = StealthSweepCore.SweepItem(s, sw, _sign(pk, sw));
    }

    function _permitItem(uint256 pk, address spender, uint256 value)
        internal
        view
        returns (StealthSweepCore.PermitItem memory p)
    {
        address owner = vm.addr(pk);
        uint256 dl = block.timestamp + 1 hours;
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                usdc.DOMAIN_SEPARATOR(),
                keccak256(abi.encode(usdc.PERMIT_TYPEHASH(), owner, spender, value, usdc.nonces(owner), dl))
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        p = StealthSweepCore.PermitItem(owner, address(usdc), value, dl, v, r, s);
    }

    function _noPermits() internal pure returns (StealthSweepCore.PermitItem[] memory p) {
        p = new StealthSweepCore.PermitItem[](0);
    }

    function _noDrains() internal pure returns (StealthSweepCore.SweepItem[] memory d) {
        d = new StealthSweepCore.SweepItem[](0);
    }
}
