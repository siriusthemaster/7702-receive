// SPDX-License-Identifier: CC0-1.0
pragma solidity ^0.8.28;

/// @notice Post-Quantum Account Facts (ethereum/ERCs PR 2327, draft by soli0x). Copied from the
/// draft of 6 Dec 2026. ERC-165 id = XOR of the six selectors.
interface IPostQuantumAccount {
    event PQKeyRotated(uint256 indexed keyIndex, bytes32 nextCommitment);

    function pqScheme() external view returns (string memory);
    function pqKeyCommitment() external view returns (bytes32);
    function pqKeyIndex() external view returns (uint256);
    function classicalAuthorities() external view returns (address[] memory);
    function classicalCosigners() external view returns (address[] memory);
    function upgradeAuthorities() external view returns (address[] memory);
}

interface IERC165Facts {
    function supportsInterface(bytes4 interfaceId) external view returns (bool);
}
