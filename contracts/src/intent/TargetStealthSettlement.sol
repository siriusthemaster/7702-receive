// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title TargetStealthSettlement
/// @notice Target-chain solver fulfillment emitting an ERC-5564 Announcement and immutable fill commitment
///         for cross-chain verification, with non-reentrant ETH forwarding to the stealth address.
contract TargetStealthSettlement {
    uint256 public constant SCHEME_ID_SECP256K1 = 1;

    /// @notice Recorded fills, keyed by intent and by the full fill commitment. The commitment binds
    ///         `intentId`, target chain id, stealth address, ephemeral key hash, amount and solver, so a fill
    ///         with a wrong recipient, a dust amount or an unrelated filler records a different key and can
    ///         never occupy the slot of the real solver's fill.
    mapping(bytes32 intentId => mapping(bytes32 fillCommitment => bool recorded)) public fillCommitments;
    uint256 private _locked = 1;

    event Announcement(
        uint256 indexed schemeId,
        address indexed stealthAddress,
        address indexed caller,
        bytes ephemeralPubKey,
        bytes metadata
    );
    event IntentFilled(
        bytes32 indexed intentId,
        address indexed solver,
        address indexed stealthAddress,
        uint256 amount,
        bytes32 fillCommitment
    );

    error Reentrancy();
    error AlreadyFilled();
    error InvalidIntentId();
    error EmptyEphemeralPubKey();
    error ZeroAddress();
    error ZeroAmount();
    error EthTransferFailed();

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    /// @notice Canonical fill commitment recorded by `fillEthIntent` on this chain.
    function computeFillCommitment(
        bytes32 intentId,
        address stealthAddress,
        bytes32 ephemeralPubKeyHash,
        uint256 amount,
        address solver
    ) public view returns (bytes32) {
        return keccak256(abi.encode(intentId, block.chainid, stealthAddress, ephemeralPubKeyHash, amount, solver));
    }

    function fillEthIntent(
        bytes32 intentId,
        address stealthAddress,
        bytes calldata ephemeralPubKey,
        bytes calldata metadata
    ) external payable nonReentrant returns (bytes32 commitment) {
        if (intentId == bytes32(0)) revert InvalidIntentId();
        if (stealthAddress == address(0)) revert ZeroAddress();
        if (ephemeralPubKey.length == 0) revert EmptyEphemeralPubKey();
        if (msg.value == 0) revert ZeroAmount();

        commitment = computeFillCommitment(intentId, stealthAddress, keccak256(ephemeralPubKey), msg.value, msg.sender);
        // Only an identical replay (same intent, recipient, key, amount and solver) is rejected.
        if (fillCommitments[intentId][commitment]) revert AlreadyFilled();
        fillCommitments[intentId][commitment] = true;

        emit Announcement(SCHEME_ID_SECP256K1, stealthAddress, msg.sender, ephemeralPubKey, metadata);
        emit IntentFilled(intentId, msg.sender, stealthAddress, msg.value, commitment);

        (bool ok,) = stealthAddress.call{value: msg.value}("");
        if (!ok) revert EthTransferFailed();
    }
}
