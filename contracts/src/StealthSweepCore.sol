// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {StealthSweep7702} from "./vendor/StealthSweep7702.sol";
import {EXPECTED_RUNTIME_CODEHASH} from "./vendor/StealthSweep7702CodeHash.sol";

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
    /// @notice Code hash of SWEEP_IMPL. Deployment and drain sweeps revert if the code there differs.
    bytes32 public constant SWEEP_IMPL_CODEHASH = EXPECTED_RUNTIME_CODEHASH;

    event BatchSwept(address indexed account, uint256 drains, uint256 permits, address feeToken, uint256 fee, address sponsor);

    error NotDelegated(address stealth);
    error DelegateCodeHashMismatch(bytes32 got, bytes32 pinned);
    error FeeTooHigh(uint256 fee, uint256 cap);
    error SponsorNotAllowed(address sponsor);
    error BadPolicy();
    error FeeTransferFailed();
    error PermitPullFailed(address token);
    error WrongDestination(address stealth, address to);
    error FeeRecipientRequired(address stealth);
    error Reentrancy();

    constructor(address sweepImpl, address registry) {
        _checkSweepImplCode(sweepImpl);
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
    function _pull(address account, SweepItem[] calldata drains, PermitItem[] calldata permits, address permitSpender)
        internal
    {
        for (uint256 i; i < drains.length; ++i) {
            SweepItem calldata d = drains[i];
            if (d.sweep.to != account) revert WrongDestination(d.stealth, d.sweep.to);
            _sweepOne(d);
        }
        for (uint256 i; i < permits.length; ++i) {
            PermitItem calldata p = permits[i];
            // try/catch: a front-run permit must not brick the batch; transferFrom still needs the allowance.
            try IERC20PermitMin(p.token).permit(p.stealth, permitSpender, p.value, p.deadline, p.v, p.r, p.s) {} catch {}
            (bool ok, bytes memory r) =
                p.token.call(abi.encodeWithSelector(0x23b872dd, p.stealth, account, p.value));
            if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert PermitPullFailed(p.token);
        }
    }

    function _checkSweepImplCode(address sweepImpl) private view {
        bytes32 got = sweepImpl.codehash;
        if (got != SWEEP_IMPL_CODEHASH) revert DelegateCodeHashMismatch(got, SWEEP_IMPL_CODEHASH);
    }

    /// @dev A stealth-level fee with feeRecipient == 0 would pay msg.sender, which is this contract. Refuse it.
    function _sweepOne(SweepItem calldata d) internal {
        if (!isSweepDelegated(d.stealth)) revert NotDelegated(d.stealth);
        // The designator names an address only; also check which code is there.
        _checkSweepImplCode(SWEEP_IMPL);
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
