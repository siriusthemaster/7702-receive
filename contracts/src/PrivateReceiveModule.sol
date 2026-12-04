// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {StealthSweepCore, IERC6538Registry} from "./StealthSweepCore.sol";

interface IERC7579Execution {
    function executeFromExecutor(bytes32 mode, bytes calldata executionCalldata)
        external
        payable
        returns (bytes[] memory);
}

/// @title PrivateReceiveModule
/// @notice ERC-7579 executor module (type 2). On install it registers the account's stealth
/// meta-address in ERC-6538 through the account. Afterwards any sponsor may batch-sweep one-time
/// stealth addresses into the account; the account reimburses the sponsor out of the swept funds,
/// capped by its own policy.
contract PrivateReceiveModule is StealthSweepCore {
    uint256 public constant TYPE_EXECUTOR = 2;
    bytes32 private constant MODE_SINGLE = bytes32(0);

    mapping(address account => Policy) internal _policy;
    mapping(address account => bool) public isInitialized;

    error NotInstalled(address account);
    error AlreadyInstalled(address account);
    error PermitNeedsAccount();

    constructor(address drainImpl, address registry) StealthSweepCore(drainImpl, registry) {}

    // ----- ERC-7579 module interface -----

    function isModuleType(uint256 typeId) external pure returns (bool) {
        return typeId == TYPE_EXECUTOR;
    }

    /// @param data abi.encode(bytes metaAddress, uint16 feeCapBps, address sponsor)
    function onInstall(bytes calldata data) external {
        if (isInitialized[msg.sender]) revert AlreadyInstalled(msg.sender);
        (bytes memory meta, uint16 cap, address sponsor) = abi.decode(data, (bytes, uint16, address));
        if (cap > MAX_FEE_CAP_BPS) revert BadPolicy();
        isInitialized[msg.sender] = true;
        _policy[msg.sender] = Policy(cap, sponsor);
        if (meta.length != 0) {
            _exec(msg.sender, REGISTRY, 0, abi.encodeCall(IERC6538Registry.registerKeys, (1, meta)));
        }
    }

    function onUninstall(bytes calldata) external {
        delete isInitialized[msg.sender];
        delete _policy[msg.sender];
    }

    // ----- config -----

    function policyOf(address account) external view returns (Policy memory) {
        return _policy[account];
    }

    function setPolicy(uint16 feeCapBps, address sponsor) external {
        if (!isInitialized[msg.sender]) revert NotInstalled(msg.sender);
        if (feeCapBps > MAX_FEE_CAP_BPS) revert BadPolicy();
        _policy[msg.sender] = Policy(feeCapBps, sponsor);
    }

    // ----- sweep -----

    /// @notice Sweep one-time stealth addresses into `account`.
    /// Drain items are safe for anyone to relay: each stealth signature fixes `account` as destination.
    /// Permit items name this module as spender, so only the account itself may use them (for example
    /// from an ERC-4337 UserOperation paid by a paymaster); otherwise a relayer could redirect them.
    function batchSweep(address account, DrainItem[] calldata drains, PermitItem[] calldata permits, Fee calldata fee)
        external
    {
        if (!isInitialized[account]) revert NotInstalled(account);
        if (permits.length != 0 && msg.sender != account) revert PermitNeedsAccount();
        uint256 before = _balance(account, fee.token);
        _pull(account, drains, permits, address(this));
        uint256 swept = _balance(account, fee.token) - before;
        _checkFee(_policy[account], fee, swept, msg.sender);
        if (fee.amount != 0 && msg.sender != account) {
            if (fee.token == address(0)) {
                _exec(account, msg.sender, fee.amount, "");
            } else {
                _exec(account, fee.token, 0, abi.encodeWithSelector(0xa9059cbb, msg.sender, fee.amount));
            }
        }
        emit BatchSwept(account, drains.length, permits.length, fee.token, fee.amount, msg.sender);
    }

    function _exec(address account, address target, uint256 value, bytes memory data) private {
        IERC7579Execution(account).executeFromExecutor(MODE_SINGLE, abi.encodePacked(target, value, data));
    }
}
