// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PrivateReceive7702} from "../../src/PrivateReceive7702.sol";
import {StealthSweepCore} from "../../src/StealthSweepCore.sol";

/// @title PrivateReceivePolicyInvariant
/// @notice Medusa invariant harness for PrivateReceive7702 policy isolation and zero-pull fee safety.
/// @author Sirius (@siriusthemaster)
contract PrivateReceivePolicyInvariant {
    PrivateReceive7702 public immutable delegate;
    uint256 public totalFundedEth;

    constructor() payable {
        delegate = new PrivateReceive7702(address(0x1111), address(0x2222));
    }

    receive() external payable {}

    /// @notice Fund the delegate with ETH via receive().
    function fuzz_fundDelegate(uint96 amount) external payable {
        uint256 sendVal = amount;
        if (sendVal > address(this).balance) {
            sendVal = address(this).balance;
        }
        if (sendVal == 0) return;
        (bool ok,) = address(delegate).call{value: sendVal}("");
        assert(ok);
        totalFundedEth += sendVal;
    }

    /// @notice External callers must never be able to modify the delegate's policy via setPolicy.
    function fuzz_externalSetPolicyRejected(uint16 feeCapBps, address sponsor) external {
        (bool ok, bytes memory ret) = address(delegate).call(
            abi.encodeWithSelector(PrivateReceive7702.setPolicy.selector, feeCapBps, sponsor)
        );
        assert(!ok);
        assert(ret.length >= 4 && bytes4(ret) == PrivateReceive7702.OnlySelf.selector);
    }

    /// @notice External callers must never be able to modify the delegate's policy via setup.
    function fuzz_externalSetupRejected(bytes calldata metaAddress, uint16 feeCapBps, address sponsor) external {
        (bool ok, bytes memory ret) = address(delegate).call(
            abi.encodeWithSelector(PrivateReceive7702.setup.selector, metaAddress, feeCapBps, sponsor)
        );
        assert(!ok);
        assert(ret.length >= 4 && bytes4(ret) == PrivateReceive7702.OnlySelf.selector);
    }

    /// @notice A sponsor cannot extract any fee from pre-existing delegate ETH when nothing is pulled.
    function fuzz_zeroPullCannotExtractFee(uint128 feeAmount) external {
        StealthSweepCore.SweepItem[] memory drains = new StealthSweepCore.SweepItem[](0);
        StealthSweepCore.PermitItem[] memory permits = new StealthSweepCore.PermitItem[](0);
        StealthSweepCore.Fee memory fee = StealthSweepCore.Fee({token: address(0), amount: uint256(feeAmount)});

        uint256 balBefore = address(delegate).balance;
        (bool ok,) = address(delegate).call(
            abi.encodeWithSelector(PrivateReceive7702.batchSweep.selector, drains, permits, fee)
        );
        if (feeAmount > 0) {
            assert(!ok);
        }
        assert(address(delegate).balance == balBefore);
    }

    /// @notice Invariant: external calls never mutate the delegate policy slot.
    function property_policyUnmodified() external view returns (bool) {
        StealthSweepCore.Policy memory p = delegate.policy();
        return p.feeCapBps == 0 && p.sponsor == address(0);
    }

    /// @notice Invariant: pre-existing delegate ETH balance never drops below funded amount.
    function property_delegateBalancePreserved() external view returns (bool) {
        return address(delegate).balance >= totalFundedEth;
    }

    /// @notice Invariant: MAX_FEE_CAP_BPS remains bounded at 20% (2000 bps).
    function property_maxFeeCapBounded() external view returns (bool) {
        return delegate.MAX_FEE_CAP_BPS() == 2_000;
    }
}
