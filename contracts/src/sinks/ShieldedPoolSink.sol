// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibClone} from "solady/utils/LibClone.sol";
import {CloneSink, IForwarder} from "./CloneSink.sol";

/// @notice Shape of a generic commitment-based pool deposit. Used by the test mock only.
interface IShieldedPool {
    function deposit(address token, uint256 amount, bytes32 commitment) external payable;
}

/// @dev Clone implementation. Immutable args (read from the clone's code): sink (20) | pool (20) | commitment (32).
/// Its only power is to deposit its own balance into the pool under that commitment.
contract PoolDepositForwarder is IForwarder {
    error OnlySink();

    receive() external payable {}

    function flush(address token) external {
        address sink = address(bytes20(LibClone.argsOnClone(address(this), 0, 20)));
        address pool = address(bytes20(LibClone.argsOnClone(address(this), 20, 40)));
        bytes32 commitment = bytes32(LibClone.argsOnClone(address(this), 40, 72));
        if (msg.sender != sink) revert OnlySink();
        if (token == address(0)) {
            uint256 bal = address(this).balance;
            if (bal != 0) IShieldedPool(pool).deposit{value: bal}(address(0), bal, commitment);
            return;
        }
        (bool okB, bytes memory b) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        require(okB && b.length >= 32, "balanceOf");
        uint256 amt = abi.decode(b, (uint256));
        if (amt == 0) return;
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0x095ea7b3, pool, amt));
        require(ok && (r.length == 0 || abi.decode(r, (bool))), "approve");
        IShieldedPool(pool).deposit(token, amt, commitment);
    }
}

/// @title ShieldedPoolSink
/// @notice Example IStealthSink for a generic pool. params = abi.encode(bytes32 commitment).
contract ShieldedPoolSink is CloneSink {
    IShieldedPool public immutable POOL;

    constructor(IShieldedPool pool) CloneSink(address(new PoolDepositForwarder())) {
        POOL = pool;
    }

    function _args(bytes calldata params) internal view override returns (bytes memory) {
        return abi.encodePacked(address(this), address(POOL), abi.decode(params, (bytes32)));
    }
}
