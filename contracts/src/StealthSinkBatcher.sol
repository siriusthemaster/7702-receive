// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {StealthSweepCore} from "./StealthSweepCore.sol";
import {IStealthSink} from "./sinks/IStealthSink.sol";

/// @title StealthSinkBatcher
/// @notice Stateless relayer helper that sweeps one-time stealth addresses to a sink (or to any
/// signed destination, for example fresh addresses) without touching the user's account. The user's
/// public account appears nowhere in these calls. Sponsors are paid per item through the signed
/// Sweep fee, which must name an explicit feeRecipient.
contract StealthSinkBatcher is StealthSweepCore {
    error SinkMismatch(uint256 index);
    error LengthMismatch();

    constructor(address sweepImpl) StealthSweepCore(sweepImpl, address(0)) {}

    /// @notice Sweep each item to whatever destination its one-time key signed.
    function sweepMany(SweepItem[] calldata items) external {
        for (uint256 i; i < items.length; ++i) {
            _sweepOne(items[i]);
        }
    }

    /// @notice Sweep item i to sink.sinkAddress(salts[i]) and settle it. One salt (commitment) per
    /// item keeps the items unlinked at the destination; they are still linked by sharing this tx.
    function sweepToSink(SweepItem[] calldata items, IStealthSink sink, bytes32[] calldata salts, address[] calldata settleTokens)
        external
    {
        if (items.length != salts.length) revert LengthMismatch();
        for (uint256 i; i < items.length; ++i) {
            if (items[i].sweep.to != sink.sinkAddress(salts[i])) revert SinkMismatch(i);
            _sweepOne(items[i]);
        }
        for (uint256 i; i < salts.length; ++i) {
            // the same salt may repeat; settle is idempotent on an empty balance
            sink.settle(salts[i], settleTokens);
        }
    }
}
