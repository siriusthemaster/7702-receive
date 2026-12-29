// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {StealthSweepCore, IERC6538Registry} from "./StealthSweepCore.sol";

/// @title PrivateReceive7702
/// @notice Minimal EIP-7702 delegate for a user's main EOA. Gives the EOA an ERC-6538 stealth
/// meta-address and lets any sponsor batch-sweep many one-time stealth addresses into it in one
/// transaction, reimbursed out of the swept funds under a cap the EOA set.
/// @dev Runs in the main EOA's context. Policy lives in a namespaced slot so it does not collide
/// with other delegates. The EOA key keeps full control; this code adds no owner functions beyond
/// self-calls.
contract PrivateReceive7702 is StealthSweepCore {
    bytes32 private constant POLICY_SLOT = bytes32(uint256(keccak256("ephemeral.private.receive7702.policy")) - 1);

    error OnlySelf();
    error PermitNeedsAccount();

    constructor(address sweepImpl, address registry) StealthSweepCore(sweepImpl, registry) {}

    modifier onlySelf() {
        if (msg.sender != address(this)) revert OnlySelf();
        _;
    }

    receive() external payable {}

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC1155Received.selector;
    }

    function policy() public view returns (Policy memory p) {
        bytes32 slot = POLICY_SLOT;
        uint256 raw;
        assembly { raw := sload(slot) }
        p.feeCapBps = uint16(raw);
        p.sponsor = address(uint160(raw >> 16));
    }

    /// @notice Register the stealth meta-address (scheme 1) for this EOA in ERC-6538 and set the fee policy.
    function setup(bytes calldata metaAddress, uint16 feeCapBps, address sponsor) external onlySelf {
        _setPolicy(feeCapBps, sponsor);
        if (metaAddress.length != 0) IERC6538Registry(REGISTRY).registerKeys(1, metaAddress);
    }

    function setPolicy(uint16 feeCapBps, address sponsor) external onlySelf {
        _setPolicy(feeCapBps, sponsor);
    }

    /// @notice Anyone (a sponsor) sweeps one-time stealth addresses into this account.
    /// Sweep items are bound to this account by the stealth signatures; permits name this account as spender.
    function batchSweep(SweepItem[] calldata drains, PermitItem[] calldata permits, Fee calldata fee)
        external
        nonReentrant
    {
        if (permits.length != 0 && msg.sender != address(this)) revert PermitNeedsAccount();
        uint256 before = _balance(address(this), fee.token);
        uint256 unbacked = _pull(address(this), drains, permits, address(this), fee.token);
        uint256 swept = _balance(address(this), fee.token) - before;
        // Only eligible inflow contributes to the fee basis.
        swept = swept > unbacked ? swept - unbacked : 0;
        _checkFee(policy(), fee, swept, msg.sender);
        if (fee.amount != 0) {
            if (fee.token == address(0)) {
                (bool ok,) = msg.sender.call{value: fee.amount}("");
                if (!ok) revert FeeTransferFailed();
            } else {
                (bool ok, bytes memory r) =
                    fee.token.call(abi.encodeWithSelector(0xa9059cbb, msg.sender, fee.amount));
                if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert FeeTransferFailed();
            }
        }
        emit BatchSwept(address(this), drains.length, permits.length, fee.token, fee.amount, msg.sender);
    }

    function _setPolicy(uint16 feeCapBps, address sponsor) private {
        if (feeCapBps > MAX_FEE_CAP_BPS) revert BadPolicy();
        uint256 raw = uint256(feeCapBps) | (uint256(uint160(sponsor)) << 16);
        bytes32 slot = POLICY_SLOT;
        assembly { sstore(slot, raw) }
    }
}
