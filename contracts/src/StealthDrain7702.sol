// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title StealthDrain7702
/// @notice EIP-7702 delegation target for a one-time ERC-5564 stealth EOA.
/// The stealth key signs (1) a 7702 authorization pointing the EOA at this code and (2) an EIP-712
/// Drain that fixes the destination. Anyone may then call drain(); funds can only go to the signed
/// `to`. The stealth EOA never needs ETH: whoever submits the transaction pays the gas.
/// @dev Runs in the stealth EOA's context (address(this) == stealth address). The only storage is a
/// nonce in a namespaced slot.
contract StealthDrain7702 {
    bytes32 public constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant DRAIN_TYPEHASH =
        keccak256("Drain(address to,address[] tokens,bool eth,uint256 nonce,uint256 deadline)");
    bytes32 private constant NAME_HASH = keccak256("EphemeralStealthDrain");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant NONCE_SLOT = bytes32(uint256(keccak256("ephemeral.stealth.drain7702.nonce")) - 1);
    uint256 private constant HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    error Expired();
    error BadSignature();
    error TransferFailed(address token);

    receive() external payable {}

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC1155Received.selector;
    }

    function drainNonce() public view returns (uint256 n) {
        bytes32 slot = NONCE_SLOT;
        assembly { n := sload(slot) }
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    function drainDigest(address to, address[] calldata tokens, bool eth, uint256 nonce, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        bytes32 structHash = keccak256(
            abi.encode(DRAIN_TYPEHASH, to, keccak256(abi.encodePacked(tokens)), eth, nonce, deadline)
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// @notice Send the full balance of each token (and optionally all ETH) to `to`.
    /// @param sig 65 bytes r || s || v by the stealth key over Drain(to, tokens, eth, drainNonce(), deadline).
    function drain(address to, address[] calldata tokens, bool eth, uint256 deadline, bytes calldata sig) external {
        if (block.timestamp > deadline) revert Expired();
        uint256 n = drainNonce();
        _checkSig(drainDigest(to, tokens, eth, n, deadline), sig);
        bytes32 slot = NONCE_SLOT;
        assembly { sstore(slot, add(n, 1)) }

        for (uint256 i; i < tokens.length; ++i) {
            _sendAll(tokens[i], to);
        }
        if (eth && address(this).balance > 0) {
            (bool ok,) = to.call{value: address(this).balance}("");
            if (!ok) revert TransferFailed(address(0));
        }
    }

    function _sendAll(address t, address to) private {
        (bool okB, bytes memory b) = t.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!okB || b.length < 32) revert TransferFailed(t);
        uint256 bal = abi.decode(b, (uint256));
        if (bal == 0) return;
        (bool ok, bytes memory r) = t.call(abi.encodeWithSelector(0xa9059cbb, to, bal));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert TransferFailed(t);
    }

    function _checkSig(bytes32 digest, bytes calldata sig) private view {
        if (sig.length != 65) revert BadSignature();
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > HALF_N) revert BadSignature();
        address signer = ecrecover(digest, v, r, s);
        if (signer == address(0) || signer != address(this)) revert BadSignature();
    }
}
