// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface IModule {
    function onInstall(bytes calldata) external;
    function onUninstall(bytes calldata) external;
    function isModuleType(uint256) external view returns (bool);
}

/// @dev Tiny ERC-7579-shaped account: owner-controlled, executors via executeFromExecutor (single call mode).
contract MockAccount7579 {
    address public owner;
    mapping(address => bool) public isExecutor;

    constructor(address o) {
        owner = o;
    }

    receive() external payable {}

    function installModule(uint256 typeId, address module, bytes calldata initData) external {
        require(msg.sender == owner || msg.sender == address(this), "auth");
        require(typeId == 2 && IModule(module).isModuleType(2), "type");
        isExecutor[module] = true;
        IModule(module).onInstall(initData);
    }

    function uninstallModule(uint256, address module, bytes calldata data) external {
        require(msg.sender == owner, "auth");
        isExecutor[module] = false;
        IModule(module).onUninstall(data);
    }

    function execute(address target, uint256 value, bytes calldata data) external returns (bytes memory) {
        require(msg.sender == owner, "auth");
        (bool ok, bytes memory r) = target.call{value: value}(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
        return r;
    }

    function executeFromExecutor(bytes32 mode, bytes calldata exec) external payable returns (bytes[] memory out) {
        require(isExecutor[msg.sender], "not executor");
        require(mode == bytes32(0), "mode");
        address target = address(bytes20(exec[0:20]));
        uint256 value = uint256(bytes32(exec[20:52]));
        (bool ok, bytes memory r) = target.call{value: value}(exec[52:]);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
        out = new bytes[](1);
        out[0] = r;
    }
}
