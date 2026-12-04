// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @dev ERC-5564 announcer, same event as the canonical singleton.
contract ERC5564Announcer {
    event Announcement(
        uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata
    );

    function announce(uint256 schemeId, address stealthAddress, bytes memory ephemeralPubKey, bytes memory metadata)
        external
    {
        emit Announcement(schemeId, stealthAddress, msg.sender, ephemeralPubKey, metadata);
    }
}
