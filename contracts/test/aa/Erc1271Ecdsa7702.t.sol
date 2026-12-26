// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {StealthSweep7702} from "../../src/vendor/StealthSweep7702.sol";
import {StealthSweepAccount} from "../../src/aa/StealthSweepAccount.sol";
import {PrivateReceive7702} from "../../src/PrivateReceive7702.sol";
import {ERC6538Registry} from "../mocks/ERC6538Registry.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {SignerERC7702} from "@openzeppelin/contracts/utils/cryptography/signers/SignerERC7702.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {SignatureCheckerLib} from "solady/utils/SignatureCheckerLib.sol";

/// Typical 7702 delegate: ERC-1271 by ECDSA of the EOA key (OpenZeppelin SignerERC7702, raw hash, no ERC-7739 wrap).
contract Ecdsa1271Delegate is SignerERC7702, IERC1271 {
    function isValidSignature(bytes32 h, bytes calldata sig) external view virtual returns (bytes4) {
        return _rawSignatureValidation(h, sig) ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

/// Same delegate, but once the account marks itself post-quantum only, the ECDSA path in isValidSignature is closed.
contract PqGated1271Delegate is Ecdsa1271Delegate {
    bytes32 private constant PQ_ONLY_SLOT = bytes32(uint256(keccak256("ephemeral.test.pqonly")) - 1);

    function markPqOnly() external {
        require(msg.sender == address(this), "only self");
        bytes32 s = PQ_ONLY_SLOT;
        assembly { sstore(s, 1) }
    }

    function pqOnly() public view returns (bool on) {
        bytes32 s = PQ_ONLY_SLOT;
        assembly { on := sload(s) }
    }

    function isValidSignature(bytes32 h, bytes calldata sig) external view override returns (bytes4) {
        if (pqOnly()) return bytes4(0xffffffff);
        return _rawSignatureValidation(h, sig) ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

contract GasProbe {
    /// staticcall with no return copy; g is the gas of the CALL incl. account access and the callee's execution.
    function measure(address a, bytes calldata data) external view returns (bool ok, bytes4 m, uint256 g) {
        assembly {
            let p := mload(0x40)
            calldatacopy(p, data.offset, data.length)
            mstore(0, 0)
            let g0 := gas()
            ok := staticcall(gas(), a, p, data.length, 0, 32)
            g := sub(g0, gas())
            m := and(mload(0), 0xffffffff00000000000000000000000000000000000000000000000000000000)
        }
    }
}

contract OzChecker {
    function check(address s, bytes32 h, bytes calldata sig) external view returns (bool) {
        return SignatureChecker.isValidSignatureNow(s, h, sig);
    }
}

contract SoladyChecker {
    function check(address s, bytes32 h, bytes calldata sig) external view returns (bool) {
        return SignatureCheckerLib.isValidSignatureNow(s, h, sig);
    }
}

/// ERC-1271 with ECDSA on 7702 delegated EOAs (data for the ERC-8549 thread, post 14 and 16).
contract Erc1271Ecdsa7702Test is Test {
    uint256 constant PK = 0xA11CE;
    uint256 constant OTHER = 0xB0B;
    uint256 constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    address eoa;
    bytes32 constant H = keccak256("erc-8549 statement");
    OzChecker oz;
    GasProbe probe;
    address impl;
    SoladyChecker sol;

    function setUp() public {
        eoa = vm.addr(PK);
        oz = new OzChecker();
        sol = new SoladyChecker();
        probe = new GasProbe();
    }

    function setImpl(address i) external {
        impl = i;
    }

    function _sig(uint256 pk, bytes32 h) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, h);
        return abi.encodePacked(r, s, v);
    }

    function _highS(bytes memory sig) internal pure returns (bytes memory) {
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
        return abi.encodePacked(r, bytes32(N - uint256(s)), v == 27 ? uint8(28) : uint8(27));
    }

    /// Returns (call ok, returned word, gas of the call). In this harness the call pays cold access for the EOA and
    /// for its 7702 delegate (2 x 2600), so the number is the first-call cost; the delegate's own execution is in -vvvv.
    function _call1271(bytes memory sig) internal view returns (bool ok, bytes4 magic, uint256 g) {
        bytes memory data = abi.encodeCall(IERC1271.isValidSignature, (H, sig));
        (ok, magic, g) = probe.measure(eoa, data);
    }

    // 0. Before delegation the stealth address is a plain EOA: both checkers take its ECDSA signature.
    function test_plainEoa_checkersAcceptEcdsa() public view {
        assertEq(eoa.code.length, 0);
        assertTrue(oz.check(eoa, H, _sig(PK, H)));
        assertTrue(sol.check(eoa, H, _sig(PK, H)));
    }

    // 1. Our three delegates expose no isValidSignature: the 1271 door is closed, ECDSA via ecrecover is still the key.
    function _ourDelegateCase(address impl, string memory name) internal {
        this.setImpl(impl);
        vm.signAndAttachDelegation(impl, PK);
        assertEq(eoa.code.length, 23);
        (bool ok,, uint256 g) = _call1271(_sig(PK, H));
        assertFalse(ok, "isValidSignature must revert");
        assertFalse(oz.check(eoa, H, _sig(PK, H)), "OZ SignatureChecker");
        assertFalse(sol.check(eoa, H, _sig(PK, H)), "Solady SignatureCheckerLib");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PK, H);
        assertEq(ecrecover(H, v, r, s), eoa, "raw ecrecover still names the EOA");
        console2.log(name, "isValidSignature reverted, gas", g);
    }

    function test_ourDelegate_StealthSweep7702_no1271() public {
        _ourDelegateCase(address(new StealthSweep7702()), "StealthSweep7702");
    }

    function test_ourDelegate_StealthSweepAccount_no1271() public {
        _ourDelegateCase(address(new StealthSweepAccount(address(0xE47))), "StealthSweepAccount");
    }

    function test_ourDelegate_PrivateReceive7702_no1271() public {
        address sw = vm.deployCode("out/StealthSweep7702.sol/StealthSweep7702.json");
        _ourDelegateCase(
            address(new PrivateReceive7702(sw, address(new ERC6538Registry()))), "PrivateReceive7702"
        );
    }

    // 2. A typical ECDSA 1271 delegate: the old key signs statements for the account.
    function test_ecdsaDelegate_validInvalidHighS_gas() public {
        impl = address(new Ecdsa1271Delegate());
        vm.signAndAttachDelegation(impl, PK);
        (bool ok, bytes4 m, uint256 gValid) = _call1271(_sig(PK, H));
        assertTrue(ok);
        assertEq(m, bytes4(0x1626ba7e));
        (bool ok2, bytes4 m2, uint256 gWrong) = _call1271(_sig(OTHER, H));
        assertTrue(ok2);
        assertEq(m2, bytes4(0xffffffff));
        (bool ok3, bytes4 m3, uint256 gHigh) = _call1271(_highS(_sig(PK, H)));
        assertTrue(ok3);
        assertEq(m3, bytes4(0xffffffff), "high-s rejected");
        (bool ok4, bytes4 m4, uint256 gShort) = _call1271(new bytes(64));
        assertTrue(ok4);
        assertEq(m4, bytes4(0xffffffff), "64 zero bytes rejected");
        assertTrue(oz.check(eoa, H, _sig(PK, H)));
        assertTrue(sol.check(eoa, H, _sig(PK, H)));
        console2.log("ecdsa delegate valid gas", gValid);
        console2.log("ecdsa delegate wrong signer gas", gWrong);
        console2.log("ecdsa delegate high-s gas", gHigh);
        console2.log("ecdsa delegate 64 zero bytes gas", gShort);
    }

    // 3. Same delegate after the account marks itself pq only: ECDSA statements stop verifying.
    function test_pqGatedDelegate_closesEcdsaPath() public {
        impl = address(new PqGated1271Delegate());
        vm.signAndAttachDelegation(impl, PK);
        (bool ok, bytes4 m, uint256 gBefore) = _call1271(_sig(PK, H));
        assertTrue(ok);
        assertEq(m, bytes4(0x1626ba7e));
        vm.prank(eoa);
        PqGated1271Delegate(eoa).markPqOnly();
        (bool ok2, bytes4 m2, uint256 gAfter) = _call1271(_sig(PK, H));
        assertTrue(ok2);
        assertEq(m2, bytes4(0xffffffff));
        assertFalse(oz.check(eoa, H, _sig(PK, H)));
        assertFalse(sol.check(eoa, H, _sig(PK, H)));
        // the protocol key is untouched: raw ecrecover still names the EOA (0xef0100 code, pre EIP-8151)
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PK, H);
        assertEq(ecrecover(H, v, r, s), eoa);
        console2.log("pq gated, before mark, gas", gBefore);
        console2.log("pq gated, after mark, gas", gAfter);
    }
}
