// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {StealthSweepCore, IERC6538Registry} from "./StealthSweepCore.sol";
import {IPostQuantumAccount, IERC165Facts} from "./facts/IPostQuantumAccount.sol";

/// @title PrivateReceive7702
/// @notice Minimal EIP-7702 delegate for a user's main EOA. Gives the EOA an ERC-6538 stealth
/// meta-address and lets any sponsor batch-sweep many one-time stealth addresses into it in one
/// transaction, reimbursed out of the swept funds under a cap the EOA set.
/// @dev Runs in the main EOA's context. Policy lives in a namespaced slot so it does not collide
/// with other delegates. The EOA key keeps full control; this code adds no owner functions beyond
/// self-calls.
/// Post-Quantum Account Facts (ERC draft, PR 2327): this delegate verifies no post-quantum signature
/// and the EOA's secp256k1 key keeps full control, so it states exactly that: no PQ scheme, and the
/// account itself as classical authority and upgrade authority (implementer rule 5). Trackers label it
/// classical from the 7702 designator alone (tracker step 1). Private receive here protects who paid
/// whom (discovery), not who can spend.
contract PrivateReceive7702 is StealthSweepCore, IPostQuantumAccount, IERC165Facts {
    bytes32 private constant POLICY_SLOT = bytes32(uint256(keccak256("ephemeral.private.receive7702.policy")) - 1);

    error OnlySelf();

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

    // ------------------------------------------------------------ Post-Quantum Account Facts

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == type(IPostQuantumAccount).interfaceId || interfaceId == type(IERC165Facts).interfaceId;
    }

    /// @notice Empty: this delegate verifies no post-quantum signature (rule 4: never name one it does not verify).
    function pqScheme() external pure returns (string memory) {
        return "";
    }

    /// @notice Zero: the key that signs the next operation is the EOA's secp256k1 key, not a PQ key.
    function pqKeyCommitment() external pure returns (bytes32) {
        return bytes32(0);
    }

    function pqKeyIndex() external pure returns (uint256) {
        return 0;
    }

    /// @notice The EOA itself: its ECDSA key can always send directly or sign a new 7702 authorization (rule 5).
    function classicalAuthorities() external view returns (address[] memory a) {
        a = new address[](1);
        a[0] = address(this);
    }

    function classicalCosigners() external pure returns (address[] memory a) {
        a = new address[](0);
    }

    /// @notice The EOA itself, by re-delegating with its ECDSA key. Nobody else can change this code.
    function upgradeAuthorities() external view returns (address[] memory a) {
        a = new address[](1);
        a[0] = address(this);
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
    function batchSweep(SweepItem[] calldata drains, PermitItem[] calldata permits, Fee calldata fee) external {
        uint256 before = _balance(address(this), fee.token);
        _pull(address(this), drains, permits, address(this));
        uint256 swept = _balance(address(this), fee.token) - before;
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
