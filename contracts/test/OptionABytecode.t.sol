// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {StealthSweep7702} from "../src/vendor/StealthSweep7702.sol";
import {EXPECTED_RUNTIME_CODEHASH} from "../src/vendor/StealthSweep7702CodeHash.sol";
import {PinnedSweepEntry7702} from "../src/PinnedSweepEntry7702.sol";

/// @title OptionABytecodeTest
/// @notice D-108 delegate code hash immutability, checked on the deployed runtime code of the two Option A
/// contracts: neither can rewrite or remove code (no SELFDESTRUCT, no CREATE or CREATE2) or run foreign code
/// in its own context (no DELEGATECALL, no CALLCODE), and the entry holds no storage at all (no SSTORE), so
/// its only state is the DELEGATE_CODEHASH immutable inside its code.
/// @author Sirius (@siriusthemaster)
contract OptionABytecodeTest is Test {
    uint8 internal constant SSTORE = 0x55;
    uint8 internal constant CREATE = 0xf0;
    uint8 internal constant CALLCODE = 0xf2;
    uint8 internal constant DELEGATECALL = 0xf4;
    uint8 internal constant CREATE2 = 0xf5;
    uint8 internal constant SELFDESTRUCT = 0xff;

    /// @dev Count `op` in the executable part of `code`: PUSH data is skipped and the trailing CBOR metadata
    /// (length in the last two bytes) is cut off.
    function _count(bytes memory code, uint8 op) internal pure returns (uint256 n) {
        uint256 cbor = (uint256(uint8(code[code.length - 2])) << 8) | uint8(code[code.length - 1]);
        uint256 end = code.length - 2 - cbor;
        for (uint256 i; i < end; ++i) {
            uint8 b = uint8(code[i]);
            if (b == op) ++n;
            if (b >= 0x60 && b <= 0x7f) i += b - 0x5f;
        }
    }

    function _assertNone(bytes memory code, uint8 op, string memory what) internal pure {
        assertEq(_count(code, op), 0, what);
    }

    function test_delegateRuntimeCannotChangeOrDelegateCode() public {
        StealthSweep7702 impl = new StealthSweep7702();
        bytes memory code = address(impl).code;
        assertEq(keccak256(code), EXPECTED_RUNTIME_CODEHASH, "not the pinned build");
        _assertNone(code, SELFDESTRUCT, "SELFDESTRUCT");
        _assertNone(code, DELEGATECALL, "DELEGATECALL");
        _assertNone(code, CALLCODE, "CALLCODE");
        _assertNone(code, CREATE, "CREATE");
        _assertNone(code, CREATE2, "CREATE2");
        // Exactly three SSTORE sites: sweep bumps the nonce, setRecovery writes the nonce and the recovery.
        assertEq(_count(code, SSTORE), 3, "SSTORE sites");
    }

    function test_entryRuntimeIsStatelessAndCannotChangeCode() public {
        PinnedSweepEntry7702 entry = new PinnedSweepEntry7702(EXPECTED_RUNTIME_CODEHASH);
        bytes memory code = address(entry).code;
        _assertNone(code, SSTORE, "SSTORE");
        _assertNone(code, SELFDESTRUCT, "SELFDESTRUCT");
        _assertNone(code, DELEGATECALL, "DELEGATECALL");
        _assertNone(code, CALLCODE, "CALLCODE");
        _assertNone(code, CREATE, "CREATE");
        _assertNone(code, CREATE2, "CREATE2");
        assertEq(entry.DELEGATE_CODEHASH(), EXPECTED_RUNTIME_CODEHASH);
    }

    /// The scanner itself finds the opcodes it looks for (guards against a scanner that always says 0).
    function test_scannerDetectsOpcodes() public pure {
        // PUSH1 0x55 (data, skipped), SSTORE, DELEGATECALL, then 2 bytes of fake CBOR length 0.
        bytes memory code = hex"605555f40000";
        assertEq(_count(code, SSTORE), 1);
        assertEq(_count(code, DELEGATECALL), 1);
    }
}
