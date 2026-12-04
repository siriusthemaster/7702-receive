// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface IStealthDrain {
    function drain(address to, address[] calldata tokens, bool eth, uint256 deadline, bytes calldata sig) external;
}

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
    /// @dev One one-time stealth EOA, already delegated (or delegated in the same type-4 tx) to DRAIN_IMPL.
    struct DrainItem {
        address stealth;
        address[] tokens;
        bool eth;
        uint256 deadline;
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

    address public immutable DRAIN_IMPL;
    address public immutable REGISTRY;

    event BatchSwept(address indexed account, uint256 drains, uint256 permits, address feeToken, uint256 fee, address sponsor);

    error NotDelegated(address stealth);
    error FeeTooHigh(uint256 fee, uint256 cap);
    error SponsorNotAllowed(address sponsor);
    error BadPolicy();
    error FeeTransferFailed();
    error PermitPullFailed(address token);

    constructor(address drainImpl, address registry) {
        DRAIN_IMPL = drainImpl;
        REGISTRY = registry;
    }

    /// @notice True if `a` carries an EIP-7702 delegation designator to DRAIN_IMPL.
    function isDrainDelegated(address a) public view returns (bool) {
        bytes memory code = a.code;
        if (code.length != 23) return false;
        bytes3 prefix;
        address target;
        assembly {
            prefix := mload(add(code, 32))
            target := shr(96, mload(add(code, 35)))
        }
        return prefix == DELEGATION_PREFIX && target == DRAIN_IMPL;
    }

    function _balance(address account, address token) internal view returns (uint256) {
        return token == address(0) ? account.balance : IERC20PermitMin(token).balanceOf(account);
    }

    /// @dev Pulls every item into `account`. `permitSpender` is the address the permits were signed for.
    function _pull(address account, DrainItem[] calldata drains, PermitItem[] calldata permits, address permitSpender)
        internal
    {
        for (uint256 i; i < drains.length; ++i) {
            DrainItem calldata d = drains[i];
            if (!isDrainDelegated(d.stealth)) revert NotDelegated(d.stealth);
            IStealthDrain(d.stealth).drain(account, d.tokens, d.eth, d.deadline, d.sig);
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

    function _checkFee(Policy memory pol, Fee calldata fee, uint256 swept, address sponsor) internal pure {
        if (fee.amount == 0) return;
        if (pol.sponsor != address(0) && pol.sponsor != sponsor) revert SponsorNotAllowed(sponsor);
        uint256 cap = swept * pol.feeCapBps / 10_000;
        if (fee.amount > cap) revert FeeTooHigh(fee.amount, cap);
    }
}
