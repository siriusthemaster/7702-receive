// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// Test stand-in for a leanSPHINCS verifier contract with the EIP-8141 input layout
/// key(32) || msg(32) || pk || sig -> 32-byte 0/1, for one parameter set (pk and sig lengths are immutables).
/// Not leanSPHINCS: a "signature" is valid when its first 32 bytes equal keccak256("mock-leansphincs" || pk || msg)
/// and key == keccak256(pk).
contract MockLeanSphincsVerifier {
    uint256 public immutable PK_LENGTH;
    uint256 public immutable SIG_LENGTH;

    constructor(uint256 pkLength, uint256 sigLength) {
        PK_LENGTH = pkLength;
        SIG_LENGTH = sigLength;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        if (input.length != 64 + PK_LENGTH + SIG_LENGTH) return abi.encode(uint256(0));
        bytes32 key = bytes32(input[0:32]);
        bytes32 m = bytes32(input[32:64]);
        bytes calldata pk = input[64:64 + PK_LENGTH];
        bytes32 tag = bytes32(input[64 + PK_LENGTH:96 + PK_LENGTH]);
        bool ok = key == keccak256(pk) && tag == keccak256(abi.encodePacked("mock-leansphincs", pk, m));
        return abi.encode(ok ? uint256(1) : uint256(0));
    }
}

/// Same layout, answers 1 for everything: what a verifier replaced in place could look like.
contract AcceptAllLeanSphincsVerifier {
    fallback(bytes calldata) external returns (bytes memory) {
        return abi.encode(uint256(1));
    }
}

/// Returns a malformed (two-word) answer.
contract MalformedLeanSphincsVerifier {
    fallback(bytes calldata) external returns (bytes memory) {
        return abi.encode(uint256(1), uint256(1));
    }
}
