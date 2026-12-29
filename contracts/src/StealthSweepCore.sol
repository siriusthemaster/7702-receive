// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {StealthSweep7702} from "./vendor/StealthSweep7702.sol";

interface IERC20PermitMin {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external;
}

interface IERC6538Registry {
    function registerKeys(uint256 schemeId, bytes calldata stealthMetaAddress) external;
}

/// @notice Shared batch logic for the ERC-7579 module and the EIP-7702 account delegate.
abstract contract StealthSweepCore {
    /// @dev One one-time stealth EOA, already delegated (or delegated in the same type-4 tx) to SWEEP_IMPL.
    /// `sweep` is the shared EIP-712 Sweep from StealthSweep7702 (SDK 0.3.0), signed by the one-time key.
    struct SweepItem {
        address stealth;
        StealthSweep7702.Sweep sweep;
        bytes sig;
    }

    /// @dev One ERC-2612 permit from a stealth EOA. Works without any 7702 delegation of the stealth EOA.
    struct PermitItem {
        address stealth;
        address token;
        uint256 value;
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    /// @dev Sponsor reimbursement, paid by the receiving account out of what this batch swept in.
    struct Fee {
        address token; // address(0) = ETH
        uint256 amount;
    }

    struct Policy {
        uint16 feeCapBps; // max fee as share of the swept amount of the fee token
        address sponsor; // address(0) = any sponsor may submit and be paid
    }

    uint256 public constant MAX_FEE_CAP_BPS = 2000; // hard ceiling: 20%
    bytes3 private constant DELEGATION_PREFIX = 0xef0100;
    /// @dev EIP-1153 transient lock. Transient, so it takes no persistent slot in a delegated EOA's storage.
    bytes32 private constant REENTRANCY_SLOT = bytes32(uint256(keccak256("ephemeral.stealth.sweep.reentrancy")) - 1);

    address public immutable SWEEP_IMPL;
    address public immutable REGISTRY;

    event BatchSwept(address indexed account, uint256 drains, uint256 permits, address feeToken, uint256 fee, address sponsor);

    error NotDelegated(address stealth);
    error FeeTooHigh(uint256 fee, uint256 cap);
    error SponsorNotAllowed(address sponsor);
    error BadPolicy();
    error FeeTransferFailed();
    error PermitPullFailed(address token);
    error WrongDestination(address stealth, address to);
    error FeeRecipientRequired(address stealth);
    error Reentrancy();

    constructor(address sweepImpl, address registry) {
        SWEEP_IMPL = sweepImpl;
        REGISTRY = registry;
    }

    /// @dev batchSweep measures the fee token balance before and after _pull, and _pull calls out to
    /// tokens and stealth delegates. A nested batchSweep inside that window would count the same incoming
    /// funds toward more than one fee cap, so the entry points take this lock for the whole call.
    modifier nonReentrant() {
        bytes32 slot = REENTRANCY_SLOT;
        uint256 locked;
        assembly {
            locked := tload(slot)
        }
        if (locked != 0) revert Reentrancy();
        assembly {
            tstore(slot, 1)
        }
        _;
        assembly {
            tstore(slot, 0)
        }
    }

    /// @notice True if `a` carries an EIP-7702 delegation designator to SWEEP_IMPL.
    function isSweepDelegated(address a) public view returns (bool) {
        bytes memory code = a.code;
        if (code.length != 23) return false;
        bytes3 prefix;
        address target;
        assembly {
            prefix := mload(add(code, 32))
            target := shr(96, mload(add(code, 35)))
        }
        return prefix == DELEGATION_PREFIX && target == SWEEP_IMPL;
    }

    function _balance(address account, address token) internal view returns (uint256) {
        return token == address(0) ? account.balance : IERC20PermitMin(token).balanceOf(account);
    }

    /// @dev Pulls every item into `account`. `permitSpender` is the address the permits were signed for.
    /// Returns the part of the `feeToken` inflow excluded from the fee basis. A permit item contributes to that
    /// basis when its ERC-2612 permit increments the owner's nonce during this call.
    function _pull(
        address account,
        SweepItem[] calldata drains,
        PermitItem[] calldata permits,
        address permitSpender,
        address feeToken
    ) internal returns (uint256 unbacked) {
        for (uint256 i; i < drains.length; ++i) {
            SweepItem calldata d = drains[i];
            if (d.sweep.to != account) revert WrongDestination(d.stealth, d.sweep.to);
            _sweepOne(d);
        }
        for (uint256 i; i < permits.length; ++i) {
            unbacked += _pullPermit(permits[i], account, permitSpender, feeToken);
        }
    }

    /// @dev Transfers one permit item. Returns the `feeToken` amount excluded from the fee basis.
    function _pullPermit(PermitItem calldata p, address account, address permitSpender, address feeToken)
        private
        returns (uint256 unbacked)
    {
        // The token address must contain contract code.
        if (p.token.code.length == 0) revert PermitPullFailed(p.token);
        // Transfer from the available allowance. The fee basis includes this item only if its permit
        // increments the owner's nonce in this call.
        bool count = !_permitTookEffect(p, permitSpender) && p.token == feeToken;
        uint256 pre = count ? _balance(account, feeToken) : 0;
        (bool ok, bytes memory r) = p.token.call(abi.encodeWithSelector(0x23b872dd, p.stealth, account, p.value));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert PermitPullFailed(p.token);
        if (count) {
            uint256 post = _balance(account, feeToken);
            if (post > pre) unbacked = post - pre;
        }
    }

    /// @dev True when `permit` returns and the owner's ERC-2612 nonce increases by exactly one.
    function _permitTookEffect(PermitItem calldata p, address spender) private returns (bool) {
        (bool ok0, uint256 n0) = _nonceOf(p.token, p.stealth);
        try IERC20PermitMin(p.token).permit(p.stealth, spender, p.value, p.deadline, p.v, p.r, p.s) {}
        catch {
            return false;
        }
        (bool ok1, uint256 n1) = _nonceOf(p.token, p.stealth);
        return ok0 && ok1 && n0 != type(uint256).max && n1 == n0 + 1;
    }

    function _nonceOf(address token, address owner) private view returns (bool ok, uint256 n) {
        bytes memory r;
        (ok, r) = token.staticcall(abi.encodeWithSelector(0x7ecebe00, owner)); // nonces(address)
        if (!ok || r.length < 32) return (false, 0);
        n = abi.decode(r, (uint256));
    }

    /// @dev A stealth-level fee with feeRecipient == 0 would pay msg.sender, which is this contract. Refuse it.
    function _sweepOne(SweepItem calldata d) internal {
        if (!isSweepDelegated(d.stealth)) revert NotDelegated(d.stealth);
        if (d.sweep.fee != 0 && d.sweep.feeRecipient == address(0)) revert FeeRecipientRequired(d.stealth);
        StealthSweep7702(payable(d.stealth)).sweep(d.sweep, d.sig);
    }

    function _checkFee(Policy memory pol, Fee calldata fee, uint256 swept, address sponsor) internal pure {
        if (fee.amount == 0) return;
        if (pol.sponsor != address(0) && pol.sponsor != sponsor) revert SponsorNotAllowed(sponsor);
        uint256 cap = swept * pol.feeCapBps / 10_000;
        if (fee.amount > cap) revert FeeTooHigh(fee.amount, cap);
    }
}
