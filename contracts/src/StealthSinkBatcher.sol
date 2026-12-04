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
    error SettleOutOfGas();

    constructor(address sweepImpl) StealthSweepCore(sweepImpl, address(0)) {}

    /// @notice Sweep each item to whatever destination its one-time key signed.
    function sweepMany(SweepItem[] calldata items) external {
        for (uint256 i; i < items.length; ++i) {
            _sweepOne(items[i]);
        }
    }

    event SettleFailed(uint256 indexed index);

    /// @notice Sweep item i to sink.sinkAddress(params[i]) and settle it. One params blob (for example one
    /// pool commitment) per item keeps the items unlinked at the destination; they are still linked by
    /// sharing this tx. A failing settle (for example a griefed commitment) does not revert the sweep: the
    /// funds stay at the sink address, where the adapter's own recovery path applies.
    function sweepToSink(SweepItem[] calldata items, IStealthSink sink, bytes[] calldata params, address[] calldata settleTokens)
        external
    {
        if (items.length != params.length) revert LengthMismatch();
        for (uint256 i; i < items.length; ++i) {
            if (items[i].sweep.to != sink.sinkAddress(params[i])) revert SinkMismatch(i);
            _sweepOne(items[i]);
        }
        for (uint256 i; i < params.length; ++i) {
            // the same params may repeat; settle is idempotent on an empty balance
            uint256 g = gasleft();
            try sink.settle(params[i], settleTokens) {} catch {
                // Treat "ran out of the 63/64 forwarded gas" (each nested frame hands back about
                // 1/64 of its gas, so a deep OOG returns several percent, hence the 1/8 bound) as a failure of the whole tx, otherwise
                // eth_estimateGas can settle on a limit where every settle silently fails.
                if (gasleft() <= g / 8) revert SettleOutOfGas();
                emit SettleFailed(i);
            }
        }
    }
}
