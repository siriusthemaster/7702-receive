// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IAccount} from "account-abstraction/interfaces/IAccount.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {IStealthSink} from "../sinks/IStealthSink.sol";

interface IERC20Lite {
    function balanceOf(address) external view returns (uint256);
    function allowance(address, address) external view returns (uint256);
}

/// @title StealthSweepAccount
/// @notice EIP-7702 delegation target that turns a one-time ERC-5564 / ERC-8441 stealth EOA into an
/// ERC-4337 v0.8 account for exactly one job: moving what it received to a destination the key signed,
/// without anyone first sending it ETH for gas.
/// - The one-time key signs the 7702 authorization (to this code) and the UserOperation (raw userOpHash).
/// - Gas comes either from a paymaster (token-only receipts) or from the account's own ETH (prefund).
/// - Paymaster mode: during validation the account approves the paymaster for exactly `fee` of
///   `feeToken`, both read from paymasterData and covered by the signed userOpHash. Execution leaves
///   that allowance in the account, and the paymaster pulls it in postOp, even if execution reverted.
///   So the paymaster is paid without trusting execution (griefing protection).
/// - Only the EntryPoint can execute, and only `exit`. There is no sponsor / signature path, so nothing
///   in the same bundle can drain the fee reserve between validation and postOp.
/// @dev Runs in the EOA's context (address(this) == the stealth address). No storage. The EntryPoint
/// nonce gives replay protection; the v0.8 userOpHash is EIP-712 over chainId and the EntryPoint.
contract StealthSweepAccount is IAccount {
    struct Exit {
        address to;               // destination: fresh address, the user's account, or sink.sinkAddress(sinkParams)
        address[] tokens;         // ERC-20s to move, full balance each (minus the fee reserve)
        bool sweepEth;            // also move the full ETH balance
        address sink;             // address(0) = plain transfer; else settle into this IStealthSink
        bytes sinkParams;         // adapter params, e.g. abi.encode(precommitment, recovery) for Privacy Pools
        address reserveToken;     // fee token the paymaster pulls in postOp (address(0) = none)
        address reserveFor;       // the paymaster (must equal paymasterAndData[0:20] when reserveToken != 0)
    }

    address public immutable ENTRY_POINT;
    uint256 private constant HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;
    uint256 private constant PM_DATA = 52; // UserOperationLib.PAYMASTER_DATA_OFFSET

    event Exited(address indexed to, address indexed sink, bool settled);

    error NotEntryPoint();
    error BadSink();
    error TransferFailed(address token);

    constructor(address entryPoint) {
        ENTRY_POINT = entryPoint;
    }

    receive() external payable {}

    function validateUserOp(PackedUserOperation calldata op, bytes32 userOpHash, uint256 missingAccountFunds)
        external
        returns (uint256 validationData)
    {
        if (msg.sender != ENTRY_POINT) revert NotEntryPoint();
        if (!_isOwnSig(userOpHash, op.signature)) return 1; // SIG_VALIDATION_FAILED
        bytes calldata pmd = op.paymasterAndData;
        if (pmd.length >= PM_DATA + 52 && op.callData.length >= 4 && bytes4(op.callData[0:4]) == this.exit.selector) {
            Exit memory e = abi.decode(op.callData[4:], (Exit));
            address pm = address(bytes20(pmd[0:20]));
            address feeToken = address(bytes20(pmd[PM_DATA:PM_DATA + 20]));
            uint256 fee = uint256(bytes32(pmd[PM_DATA + 20:PM_DATA + 52]));
            // approve only what the signed op says it reserves, for the paymaster the op names
            if (e.reserveToken == feeToken && e.reserveFor == pm && feeToken != address(0)) {
                _call(feeToken, abi.encodeWithSelector(0x095ea7b3, pm, fee));
            }
        }
        if (missingAccountFunds != 0) {
            (bool ok,) = payable(msg.sender).call{value: missingAccountFunds}("");
            (ok);
        }
        return 0;
    }

    /// @notice Move everything (minus the paymaster's reserved fee) to `e.to`, then optionally settle the sink.
    function exit(Exit calldata e) external {
        if (msg.sender != ENTRY_POINT) revert NotEntryPoint();
        if (e.sink != address(0) && IStealthSink(e.sink).sinkAddress(e.sinkParams) != e.to) revert BadSink();
        uint256 n = e.tokens.length;
        for (uint256 i; i < n; ++i) {
            address t = e.tokens[i];
            uint256 bal = IERC20Lite(t).balanceOf(address(this));
            if (t == e.reserveToken && e.reserveFor != address(0)) {
                uint256 keep = IERC20Lite(t).allowance(address(this), e.reserveFor);
                bal = bal > keep ? bal - keep : 0;
            }
            if (bal != 0) _call(t, abi.encodeWithSelector(0xa9059cbb, e.to, bal));
        }
        if (e.sweepEth && address(this).balance != 0) {
            (bool ok,) = e.to.call{value: address(this).balance}("");
            if (!ok) revert TransferFailed(address(0));
        }
        bool settled;
        if (e.sink != address(0)) {
            address[] memory st = new address[](n + (e.sweepEth ? 1 : 0));
            for (uint256 i; i < n; ++i) st[i] = e.tokens[i];
            // address(0) = ETH in IStealthSink.settle; already zero in the last slot when sweepEth
            // A griefed deposit (e.g. front-run precommitment) leaves funds in the clone, recoverable by `recovery`.
            try IStealthSink(e.sink).settle(e.sinkParams, st) {
                settled = true;
            } catch {}
        }
        emit Exited(e.to, e.sink, settled);
    }

    function _isOwnSig(bytes32 h, bytes calldata sig) private view returns (bool) {
        if (sig.length != 65) return false;
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (v < 27) v += 27;
        if (uint256(s) > HALF_N) return false;
        address got = ecrecover(h, v, r, s);
        return got != address(0) && got == address(this);
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory r) = token.call(data);
        if (!ok || (r.length != 0 && !abi.decode(r, (bool))) || token.code.length == 0) revert TransferFailed(token);
    }
}
