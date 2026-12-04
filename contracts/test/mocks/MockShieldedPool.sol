// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @dev NOT a privacy pool. Records deposits by commitment = keccak256(secret) and pays out on reveal.
/// Stands in for a real pool's deposit interface in tests only.
contract MockShieldedPool {
    mapping(bytes32 => mapping(address => uint256)) public notes;

    event Deposit(bytes32 indexed commitment, address token, uint256 amount);

    function deposit(address token, uint256 amount, bytes32 commitment) external payable {
        if (token == address(0)) {
            require(msg.value == amount, "eth");
        } else {
            (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amount));
            require(ok && (r.length == 0 || abi.decode(r, (bool))), "pull");
        }
        notes[commitment][token] += amount;
        emit Deposit(commitment, token, amount);
    }

    function withdraw(bytes32 secret, address token, address to) external {
        bytes32 c = keccak256(abi.encode(secret));
        uint256 a = notes[c][token];
        notes[c][token] = 0;
        if (token == address(0)) {
            (bool ok,) = to.call{value: a}("");
            require(ok, "eth");
        } else {
            (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0xa9059cbb, to, a));
            require(ok && (r.length == 0 || abi.decode(r, (bool))), "push");
        }
    }
}
