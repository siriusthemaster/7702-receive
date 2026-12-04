// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {BasePaymaster} from "account-abstraction/core/BasePaymaster.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";

/// @title SweepPaymaster
/// @notice Simple ERC-4337 v0.8 paymaster that only sponsors stealth sweeps into the sender.
/// It accepts a UserOperation whose callData is ERC-7579 `execute(mode, data)` in batch mode with:
///   call 0: MODULE.batchSweep(sender, ...)
///   call 1: FEE_TOKEN.transfer(address(this), amount >= minFee)   (in-band reimbursement)
/// The paymaster fronts the gas; the account pays it back out of what the sweep brought in. If the
/// sweep or the transfer fails, the whole execution reverts and the paymaster eats the gas.
/// @dev Reads only calldata and immutables during validation. Not reviewed against ERC-7562.
contract SweepPaymaster is BasePaymaster {
    struct Execution {
        address target;
        uint256 value;
        bytes callData;
    }

    bytes4 private constant EXECUTE = bytes4(keccak256("execute(bytes32,bytes)"));
    address public immutable MODULE;
    bytes4 public immutable SWEEP_SELECTOR;
    address public immutable FEE_TOKEN;
    uint256 public immutable MIN_FEE;

    error NotASweep();

    constructor(IEntryPoint ep, address module, bytes4 sweepSelector, address feeToken, uint256 minFee)
        BasePaymaster(ep)
    {
        MODULE = module;
        SWEEP_SELECTOR = sweepSelector;
        FEE_TOKEN = feeToken;
        MIN_FEE = minFee;
    }

    function _validatePaymasterUserOp(PackedUserOperation calldata op, bytes32, uint256)
        internal
        view
        override
        returns (bytes memory context, uint256 validationData)
    {
        if (!isSponsoredSweep(op.sender, op.callData)) revert NotASweep();
        return ("", 0);
    }

    function isSponsoredSweep(address sender, bytes calldata callData) public view returns (bool) {
        if (callData.length < 4 || bytes4(callData[0:4]) != EXECUTE) return false;
        (bytes32 mode, bytes memory data) = abi.decode(callData[4:], (bytes32, bytes));
        if (bytes1(mode) != 0x01 || mode[1] != 0x00) return false; // batch, revert-on-fail
        Execution[] memory ex = abi.decode(data, (Execution[]));
        if (ex.length != 2) return false;
        if (ex[0].target != MODULE || ex[0].value != 0 || _sel(ex[0].callData) != SWEEP_SELECTOR) return false;
        if (_word(ex[0].callData, 0) != uint256(uint160(sender))) return false;
        if (ex[1].target != FEE_TOKEN || ex[1].value != 0 || _sel(ex[1].callData) != 0xa9059cbb) return false;
        if (_word(ex[1].callData, 0) != uint256(uint160(address(this)))) return false;
        if (_word(ex[1].callData, 1) < MIN_FEE) return false;
        return true;
    }

    function withdrawToken(address token, address to, uint256 amount) external onlyOwner {
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        require(ok && (r.length == 0 || abi.decode(r, (bool))), "transfer");
    }

    function _sel(bytes memory b) private pure returns (bytes4 s) {
        if (b.length < 4) return 0;
        assembly { s := mload(add(b, 32)) }
    }

    /// @dev i-th 32-byte argument word after the selector.
    function _word(bytes memory b, uint256 i) private pure returns (uint256 w) {
        if (b.length < 4 + 32 * (i + 1)) return type(uint256).max;
        assembly { w := mload(add(add(b, 36), mul(i, 32))) }
    }
}
