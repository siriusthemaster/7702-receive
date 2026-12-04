// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IStealthSink} from "./IStealthSink.sol";

/// @notice Shape of a commitment-based shielded pool deposit. Adapt per pool.
interface IShieldedPool {
    function deposit(address token, uint256 amount, bytes32 commitment) external payable;
}

/// @dev Single-use forwarder deployed with CREATE2 at sinkAddress(commitment). Its only power is to
/// deposit its own balance into POOL under COMMITMENT. Code and args are fixed by the address.
contract PoolDepositForwarder {
    address public immutable SINK;
    IShieldedPool public immutable POOL;
    bytes32 public immutable COMMITMENT;

    error OnlySink();

    constructor(IShieldedPool pool, bytes32 commitment) {
        SINK = msg.sender;
        POOL = pool;
        COMMITMENT = commitment;
    }

    receive() external payable {}

    function flush(address token) external {
        if (msg.sender != SINK) revert OnlySink();
        if (token == address(0)) {
            uint256 bal = address(this).balance;
            if (bal != 0) POOL.deposit{value: bal}(address(0), bal, COMMITMENT);
            return;
        }
        (bool okB, bytes memory b) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        require(okB && b.length >= 32, "balanceOf");
        uint256 amt = abi.decode(b, (uint256));
        if (amt == 0) return;
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0x095ea7b3, address(POOL), amt));
        require(ok && (r.length == 0 || abi.decode(r, (bool))), "approve");
        POOL.deposit(token, amt, COMMITMENT);
    }
}

/// @title ShieldedPoolSink
/// @notice Example IStealthSink: salt = pool commitment. Each commitment gets its own deposit address,
/// so funds swept there can only enter the pool under that commitment.
contract ShieldedPoolSink is IStealthSink {
    IShieldedPool public immutable POOL;

    event Settled(bytes32 indexed commitment, address forwarder);

    constructor(IShieldedPool pool) {
        POOL = pool;
    }

    function sinkAddress(bytes32 salt) public view returns (address) {
        bytes32 h = keccak256(
            abi.encodePacked(
                bytes1(0xff),
                address(this),
                salt,
                keccak256(abi.encodePacked(type(PoolDepositForwarder).creationCode, abi.encode(POOL, salt)))
            )
        );
        return address(uint160(uint256(h)));
    }

    function settle(bytes32 salt, address[] calldata tokens) external {
        address f = sinkAddress(salt);
        if (f.code.length == 0) new PoolDepositForwarder{salt: salt}(POOL, salt);
        for (uint256 i; i < tokens.length; ++i) {
            PoolDepositForwarder(payable(f)).flush(tokens[i]);
        }
        emit Settled(salt, f);
    }
}
