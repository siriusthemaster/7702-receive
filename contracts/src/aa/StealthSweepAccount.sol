// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IAccount} from "account-abstraction/interfaces/IAccount.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {IStealthSink} from "../sinks/IStealthSink.sol";

interface IERC20Lite {
    function balanceOf(address) external view returns (uint256);
}

/// @title StealthSweepAccount
/// @notice EIP-7702 delegation target that turns a one-time ERC-5564 / ERC-8441 stealth EOA into an
/// ERC-4337 v0.8 account for exactly one job: moving what it received to a destination the key signed,
/// without anyone first sending it ETH for gas.
/// - The one-time key signs the 7702 authorization (to this code) and the UserOperation (raw userOpHash).
/// - Gas comes either from a paymaster (token-only receipts) or from the account's own ETH (prefund).
/// - Paymaster mode: the signed Exit names the fee token, the paymaster and `reserveAmount`. The first
///   thing `exit` does is approve the paymaster for `reserveAmount`; the sweep itself runs in a
///   self-call wrapped in try/catch, so a failing sweep (bad token, bad sink, ...) cannot undo the
///   approval, and the paymaster pulls its fee in postOp.
///   The approval is NOT done in validateUserOp: allowance[sender][paymaster] lives at
///   keccak(paymaster . keccak(sender . slot)), which ERC-7562 does not treat as sender-associated, so
///   writing it during validation is a storage-rule violation for an unstaked account (STO-010/021;
///   found by replaying the Sepolia ops through the eth-infinitism bundler with geth's erc7562Tracer).
/// - Only the EntryPoint can execute, and only `exit` (plus `setRecovery`, which is gated by the same
///   own-key UserOp signature). There is no sponsor / signature path, so nothing in the same bundle can
///   drain the fee reserve between validation and postOp, except the account's own `recovery` (below).
/// - Non-ECDSA fallback (EIP-8151 / EIP-7851): once a 0xef0101 account retires its ECDSA key, `ecrecover`
///   returns empty output for it and the own-key UserOp path can never validate again. A stealth wallet
///   that authorized sweeps only that way would be locked. While the key still works it can name a
///   `recovery` address (`setRecovery`); `recovery` can then call `recoveryExit` directly, with no
///   signature at all. `recovery` is chosen by the key holder, so it is as trusted as the key itself.
///   Paymaster note: a recovery set by the key holder could sweep the fee reserve from another op in the
///   same bundle before postOp; SweepPaymaster strikes cover that, and it is the key holder griefing its
///   own sponsor, never a third party moving funds.
/// @dev Runs in the EOA's context (address(this) == the stealth address). The only storage is the
/// optional `recovery` in a namespaced slot, never read during validation (ERC-7562 unchanged). The
/// EntryPoint nonce gives replay protection; the v0.8 userOpHash is EIP-712 over chainId and the EntryPoint.
contract StealthSweepAccount is IAccount {
    struct Exit {
        address to;               // destination: fresh address, the user's account, or sink.sinkAddress(sinkParams)
        address[] tokens;         // ERC-20s to move, full balance each (minus the fee reserve)
        bool sweepEth;            // also move the full ETH balance
        address sink;             // address(0) = plain transfer; else settle into this IStealthSink
        bytes sinkParams;         // adapter params, e.g. abi.encode(precommitment, recovery) for Privacy Pools
        address reserveToken;     // fee token the paymaster pulls in postOp (address(0) = none)
        address reserveFor;       // the paymaster (must equal paymasterAndData[0:20] when reserveToken != 0)
        uint256 reserveAmount;    // fee-token amount left in the account and approved to reserveFor (>= paymaster fee)
    }

    address public immutable ENTRY_POINT;
    uint256 private constant HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;
    /// @dev keccak256("ephemeral.stealth.sweepaccount.recovery") - 1
    bytes32 private constant RECOVERY_SLOT = bytes32(uint256(keccak256("ephemeral.stealth.sweepaccount.recovery")) - 1);
    event Exited(address indexed to, address indexed sink, bool settled);
    event ExitFailed(address indexed to, bytes reason);
    event RecoverySet(address indexed recovery);

    error NotEntryPoint();
    error NotSelf();
    error NotRecovery();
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
        // ERC-7562: validation touches only the account's own state (signature check, prefund).
        if (missingAccountFunds != 0) {
            (bool ok,) = payable(msg.sender).call{value: missingAccountFunds}("");
            (ok);
        }
        return 0;
    }

    /// @notice Approve the paymaster's reserve, then move everything else to `e.to` (and optionally settle
    /// the sink). The sweep runs in a self-call so its failure leaves the reserve approval in place.
    function exit(Exit calldata e) external {
        if (msg.sender != ENTRY_POINT) revert NotEntryPoint();
        if (e.reserveToken != address(0) && e.reserveFor != address(0) && e.reserveAmount != 0) {
            _approveReserve(e.reserveToken, e.reserveFor, e.reserveAmount);
        }
        try this.sweep(e) returns (bool settled) {
            emit Exited(e.to, e.sink, settled);
        } catch (bytes memory reason) {
            emit ExitFailed(e.to, reason);
        }
    }

    /// @notice The non-ECDSA address allowed to call `recoveryExit` (address(0) = none).
    function recovery() public view returns (address r) {
        bytes32 slot = RECOVERY_SLOT;
        assembly { r := sload(slot) }
    }

    /// @notice Name (or clear, with address(0)) the non-ECDSA fallback. Only via an own-key UserOp
    /// (EntryPoint) or a tx the key holder sends to its own address, i.e. while ECDSA still works.
    function setRecovery(address r) external {
        if (msg.sender != ENTRY_POINT && msg.sender != address(this)) revert NotEntryPoint();
        bytes32 slot = RECOVERY_SLOT;
        assembly { sstore(slot, r) }
        emit RecoverySet(r);
    }

    /// @notice Non-ECDSA sweep: `recovery` calls directly (it pays its own gas, no paymaster). Works when
    /// `ecrecover` no longer vouches for this account (EIP-8151). Reverts if the sweep fails.
    function recoveryExit(Exit calldata e) external returns (bool settled) {
        address r = recovery();
        if (r == address(0) || msg.sender != r) revert NotRecovery();
        settled = this.sweep(e);
        emit Exited(e.to, e.sink, settled);
    }

    /// @notice The sweep half of `exit`. Callable only by the account itself (the self-call from `exit`,
    /// or the key holder sending a tx to its own address).
    function sweep(Exit calldata e) external returns (bool settled) {
        if (msg.sender != address(this)) revert NotSelf();
        if (e.sink != address(0) && IStealthSink(e.sink).sinkAddress(e.sinkParams) != e.to) revert BadSink();
        uint256 n = e.tokens.length;
        bool reserving = e.reserveToken != address(0) && e.reserveFor != address(0);
        for (uint256 i; i < n; ++i) {
            address t = e.tokens[i];
            uint256 bal = IERC20Lite(t).balanceOf(address(this));
            if (reserving && t == e.reserveToken) bal = bal > e.reserveAmount ? bal - e.reserveAmount : 0;
            if (bal != 0) _call(t, abi.encodeWithSelector(0xa9059cbb, e.to, bal));
        }
        if (e.sweepEth && address(this).balance != 0) {
            (bool ok,) = e.to.call{value: address(this).balance}("");
            if (!ok) revert TransferFailed(address(0));
        }
        if (e.sink != address(0)) {
            address[] memory st = new address[](n + (e.sweepEth ? 1 : 0));
            for (uint256 i; i < n; ++i) st[i] = e.tokens[i];
            // address(0) = ETH in IStealthSink.settle; already zero in the last slot when sweepEth
            // A griefed deposit (e.g. front-run precommitment) leaves funds in the clone, recoverable by `recovery`.
            try IStealthSink(e.sink).settle(e.sinkParams, st) {
                settled = true;
            } catch {}
        }
    }

    /// @dev Signature recovery hook. Production is the plain precompile. A test harness overrides it to
    /// return address(0), which is what EIP-8151 defines for a 0xef0101 account that no longer vouches.
    function _ecrecover(bytes32 h, uint8 v, bytes32 r, bytes32 s) internal view virtual returns (address) {
        return ecrecover(h, v, r, s);
    }

    function _isOwnSig(bytes32 h, bytes calldata sig) private view returns (bool) {
        if (sig.length != 65) return false;
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (v < 27) v += 27;
        if (uint256(s) > HALF_N) return false;
        address got = _ecrecover(h, v, r, s);
        // EIP-8151 direction: the one-time key is accepted only while this account's raw code is empty or a 7702 designator.
        return got != address(0) && got == address(this) && _ecdsaCodeOk(got);
    }

    function _ecdsaCodeOk(address a) private view returns (bool) {
        bytes memory c = a.code;
        if (c.length == 0) return true;
        if (c.length != 23) return false;
        bytes32 w;
        assembly {
            w := mload(add(c, 32))
        }
        return bytes3(w) == 0xef0100;
    }

    /// @dev Approve the paymaster for the reserve. USDT and similar tokens revert when approve changes a non-zero
    /// allowance to another non-zero value, so a leftover allowance from an earlier over-reserved exit would make every
    /// later exit revert. Try the direct approve first (one call on well-behaved tokens); if it fails, reset to zero
    /// and approve again.
    function _approveReserve(address token, address spender, uint256 amount) private {
        if (_tryCall(token, abi.encodeWithSelector(0x095ea7b3, spender, amount))) return;
        _call(token, abi.encodeWithSelector(0x095ea7b3, spender, 0));
        _call(token, abi.encodeWithSelector(0x095ea7b3, spender, amount));
    }

    function _tryCall(address token, bytes memory data) private returns (bool) {
        (bool ok, bytes memory r) = token.call(data);
        if (!ok || token.code.length == 0) return false;
        if (r.length == 0) return true;
        if (r.length < 32) return false;
        return abi.decode(r, (bool));
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory r) = token.call(data);
        if (!ok || (r.length != 0 && !abi.decode(r, (bool))) || token.code.length == 0) revert TransferFailed(token);
    }
}
