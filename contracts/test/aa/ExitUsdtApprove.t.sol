// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "../Base.t.sol";
import {StealthSweepAccount} from "../../src/aa/StealthSweepAccount.sol";
import {SweepPaymaster} from "../../src/aa/SweepPaymaster.sol";
import {EntryPoint} from "account-abstraction/core/EntryPoint.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";

/// USDT-style ERC-20: approve reverts when the current allowance is non-zero and the new value is non-zero.
/// approve returns no value, like mainnet USDT.
contract UsdtLike {
    string public constant name = "Tether-like";
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
    }

    function approve(address spender, uint256 v) external returns (bool) {
        require(v == 0 || allowance[msg.sender][spender] == 0, "USDT: approve from non-zero");
        allowance[msg.sender][spender] = v;
        return true;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        return true;
    }

    function transferFrom(address from, address to, uint256 v) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) allowance[from][msg.sender] = a - v;
        balanceOf[from] -= v;
        balanceOf[to] += v;
        return true;
    }
}

// Bug report of 8 Dec 2026 (devs@): with a USDT-style fee token, one over-reserved exit leaves a leftover allowance and
/// every later paymaster exit from that address reverts at approve().
contract ExitUsdtApproveTest is Base {
    EntryPoint ep;
    StealthSweepAccount acct;
    SweepPaymaster pm;
    UsdtLike tok;
    address bundler = makeAddr("bundler");
    address dest = makeAddr("dest");
    bytes20 constant MARKER = bytes20(bytes2(0x7702));

    function setUp() public {
        _baseSetUp();
        ep = new EntryPoint();
        acct = new StealthSweepAccount(address(ep));
        tok = new UsdtLike();
        pm = new SweepPaymaster(
            IEntryPoint(address(ep)),
            SweepPaymaster.Config({
                module: address(0),
                sweepSelector: bytes4(0),
                accountImpl: address(acct),
                feeToken: address(tok),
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

    function _stealth(uint256 pk, uint256 amt) internal returns (address s) {
        s = vm.addr(pk);
        tok.mint(s, amt);
        vm.signAndAttachDelegation(address(acct), pk);
    }

    function _op(uint256 pk, uint256 reserve, uint256 fee) internal view returns (PackedUserOperation memory op) {
        StealthSweepAccount.Exit memory e;
        e.to = dest;
        e.tokens = new address[](1);
        e.tokens[0] = address(tok);
        e.reserveToken = address(tok);
        e.reserveFor = address(pm);
        e.reserveAmount = reserve;
        op.sender = vm.addr(pk);
        op.nonce = ep.getNonce(op.sender, 0);
        op.initCode = abi.encodePacked(MARKER);
        op.callData = abi.encodeCall(StealthSweepAccount.exit, (e));
        op.accountGasLimits = bytes32(uint256(400_000) << 128 | uint256(400_000));
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32(uint256(1 gwei) << 128 | uint256(2 gwei));
        op.paymasterAndData = abi.encodePacked(address(pm), uint128(200_000), uint128(120_000), address(tok), fee, uint48(0), uint48(0));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, ep.getUserOpHash(op));
        op.signature = abi.encodePacked(r, s, v);
    }

    function _handle(PackedUserOperation memory op) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(bundler, bundler);
        ep.handleOps(ops, payable(bundler));
    }

    function test_usdtLikeFeeToken_overReservedThenLaterExitsStillPay() public {
        uint256 pk = _stealthPk(305);
        address s = _stealth(pk, 100e6);
        _handle(_op(pk, 0.7e6, 0.5e6));
        assertEq(tok.balanceOf(address(pm)), 0.5e6, "exit 1 paid");
        assertEq(tok.allowance(s, address(pm)), 0.2e6, "leftover allowance after over-reserve");

        tok.mint(s, 100e6);
        _handle(_op(pk, 0.7e6, 0.5e6));
        assertEq(tok.balanceOf(address(pm)), 1.0e6, "exit 2 paid despite leftover allowance");
        assertEq(pm.strikes(s), 0, "exit 2 not struck");

        tok.mint(s, 100e6);
        _handle(_op(pk, 0.5e6, 0.5e6));
        assertEq(tok.balanceOf(address(pm)), 1.5e6, "exit 3 exact reserve paid");
        assertEq(pm.strikes(s), 0, "exit 3 not struck");
    }

    function test_usdtLikeFeeToken_freshAddressExactReserve() public {
        uint256 pk = _stealthPk(306);
        address s = _stealth(pk, 100e6);
        _handle(_op(pk, 0.5e6, 0.5e6));
        tok.mint(s, 100e6);
        _handle(_op(pk, 0.5e6, 0.5e6));
        assertEq(tok.balanceOf(address(pm)), 1.0e6, "both exact-reserve exits paid");
        assertEq(pm.strikes(s), 0);
    }
}
