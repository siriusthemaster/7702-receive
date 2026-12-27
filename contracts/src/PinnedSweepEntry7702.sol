// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {StealthSweep7702} from "./vendor/StealthSweep7702.sol";

/// @title PinnedSweepEntry7702
/// @notice Sponsor entry point for a gasless sweep of one ERC-5564 one-time stealth EOA. A sponsor submits one
/// EIP-7702 type-4 transaction (the stealth key's authorization plus a call to `sweep`) and pays the gas; the
/// stealth EOA pays the sponsor back out of the swept tokens through the signed Sweep fee.
/// @dev On-chain counterpart of the split EIP-8141 sponsor layout in ts/src/frames8141.ts. The checks here are
/// what the VERIFY frames of that layout decide before any value moves:
/// - sender VERIFY (APPROVE_EXECUTION): the stealth account runs the reviewed delegate, i.e. its code is an
///   EIP-7702 designator and EXTCODEHASH of the designated code equals DELEGATE_CODEHASH. A skipped
///   authorization (replayed nonce, wrong chain id) leaves no designator and reverts NotDelegated; a delegate
///   whose code changed after the authorization was signed reverts DelegateCodeHashMismatch.
/// - sponsor VERIFY (APPROVE_PAYMENT): a non-zero fee must go to the submitting sponsor.
/// The pin is a code hash, not an address: any deployment of the reviewed code passes, any other code fails.
contract PinnedSweepEntry7702 {
    bytes3 private constant DELEGATION_PREFIX = 0xef0100;

    /// @notice keccak256 of the reviewed delegate runtime code (EXPECTED_RUNTIME_CODEHASH for StealthSweep7702).
    bytes32 public immutable DELEGATE_CODEHASH;

    event SponsoredSweep(address indexed stealth, address indexed delegate, address indexed sponsor, uint256 fee);

    error NotDelegated(address stealth);
    error DelegateCodeHashMismatch(address delegate, bytes32 codehash);
    error FeeNotToSponsor(address feeRecipient, address sponsor);

    constructor(bytes32 delegateCodehash) {
        DELEGATE_CODEHASH = delegateCodehash;
    }

    /// @notice The EIP-7702 delegate of `a`, or address(0) when `a` has no designator.
    function delegateOf(address a) public view returns (address d) {
        bytes memory code = a.code;
        if (code.length != 23) return address(0);
        bytes3 prefix;
        assembly {
            prefix := mload(add(code, 32))
            d := shr(96, mload(add(code, 35)))
        }
        if (prefix != DELEGATION_PREFIX) return address(0);
    }

    /// @notice Sweep `stealth` with its signed Sweep. Called by the sponsor in the same type-4 transaction that
    /// carries the stealth key's authorization (or later, while the delegation is still in place).
    function sweep(address stealth, StealthSweep7702.Sweep calldata s, bytes calldata sig) external {
        address d = delegateOf(stealth);
        if (d == address(0)) revert NotDelegated(stealth);
        bytes32 h = d.codehash;
        if (h != DELEGATE_CODEHASH) revert DelegateCodeHashMismatch(d, h);
        if (s.fee != 0 && s.feeRecipient != msg.sender) revert FeeNotToSponsor(s.feeRecipient, msg.sender);
        StealthSweep7702(payable(stealth)).sweep(s, sig);
        emit SponsoredSweep(stealth, d, msg.sender, s.fee);
    }
}
