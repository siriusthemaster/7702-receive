// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title IStealthSink
/// @notice Pluggable destination for stealth sweeps that should not land on the user's public account.
/// A sink exposes a deterministic address per `salt`. The one-time key signs a Sweep with
/// `to = sinkAddress(salt)`, so the sponsor cannot change where funds go. `settle` then moves whatever
/// landed there onward (for example into a shielded pool under a commitment fixed by `salt`).
interface IStealthSink {
    /// @notice Address a Sweep must name as `to` for this salt. Must depend only on (sink, salt).
    function sinkAddress(bytes32 salt) external view returns (address);

    /// @notice Permissionless. Forwards the full balance of each token (address(0) = ETH) at sinkAddress(salt).
    function settle(bytes32 salt, address[] calldata tokens) external;
}
