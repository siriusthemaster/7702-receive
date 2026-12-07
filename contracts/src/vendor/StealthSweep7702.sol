// Vendored verbatim (body unchanged) from /workspace/tacit_stealth_spec/sdk/contracts/src/StealthSweep7702.sol
// branch feat/0.3.0-sweep, commit 2c45a3d, md5 1d885f0e6e5cd5771ed43eedad18bf63. Do not edit here; edit upstream and re-vendor.
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface IERC20Min {
    function balanceOf(address) external view returns (uint256);
}

/// @title StealthSweep7702
/// @notice EIP-7702 delegation target for a one-time ERC-5564 stealth EOA that holds no ETH.
/// The stealth key signs (1) a 7702 authorization pointing its EOA at this code and (2) an EIP-712
/// Sweep. Any sponsor submits the type-4 tx and pays gas; the EOA sends its tokens and ETH to `to`
/// and pays the sponsor `fee` out of the swept funds. Nothing here can move funds without a Sweep
/// signed by the EOA's own key, and the signed Sweep fixes the destination, the fee and its payee.
/// @dev Runs in the EOA's context (address(this) == the stealth address). The only storage is a
/// nonce in a namespaced slot, so it does not collide with whatever the EOA delegates to later.
contract StealthSweep7702 {
    struct Sweep {
        address to;            // recipient main address, or a shielded-pool deposit address
        address[] tokens;      // ERC-20s to sweep, full balance each
        bool sweepEth;         // also send the full ETH balance (after an ETH fee) to `to`
        address feeToken;      // address(0) = fee in ETH
        uint256 fee;           // sponsor reimbursement, taken first
        address feeRecipient;  // address(0) = whoever submits (msg.sender)
        uint256 nonce;
        uint256 deadline;
    }

    bytes32 public constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant SWEEP_TYPEHASH = keccak256(
        "Sweep(address to,address[] tokens,bool sweepEth,address feeToken,uint256 fee,address feeRecipient,uint256 nonce,uint256 deadline)"
    );
    bytes32 private constant NAME_HASH = keccak256("EphemeralStealthSweep");
    bytes32 private constant VERSION_HASH = keccak256("1");
    /// @dev keccak256("ephemeral.stealth.sweep7702.nonce") - 1
    bytes32 private constant NONCE_SLOT = bytes32(uint256(keccak256("ephemeral.stealth.sweep7702.nonce")) - 1);
    uint256 private constant HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    event Swept(address indexed to, address indexed feeRecipient, uint256 nonce);

    error Expired();
    error BadNonce();
    error BadSignature();
    error TransferFailed(address token);

    receive() external payable {}

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC1155Received.selector;
    }

    function sweepNonce() public view returns (uint256 n) {
        bytes32 slot = NONCE_SLOT;
        assembly { n := sload(slot) }
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    function sweepDigest(Sweep calldata s) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                SWEEP_TYPEHASH,
                s.to,
                keccak256(abi.encodePacked(s.tokens)),
                s.sweepEth,
                s.feeToken,
                s.fee,
                s.feeRecipient,
                s.nonce,
                s.deadline
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// @param sig 65 bytes r || s || v from the stealth key. Ignored on a self-call.
    function sweep(Sweep calldata s, bytes calldata sig) external {
        if (block.timestamp > s.deadline) revert Expired();
        uint256 n = sweepNonce();
        if (s.nonce != n) revert BadNonce();
        if (msg.sender != address(this)) _checkSig(sweepDigest(s), sig);
        bytes32 slot = NONCE_SLOT;
        assembly { sstore(slot, add(n, 1)) }

        address payee = s.feeRecipient == address(0) ? msg.sender : s.feeRecipient;
        if (s.fee != 0) {
            if (s.feeToken == address(0)) _sendEth(payee, s.fee);
            else _transfer(s.feeToken, payee, s.fee);
        }
        for (uint256 i; i < s.tokens.length; ++i) {
            uint256 bal = IERC20Min(s.tokens[i]).balanceOf(address(this));
            if (bal != 0) _transfer(s.tokens[i], s.to, bal);
        }
        if (s.sweepEth && address(this).balance != 0) _sendEth(s.to, address(this).balance);
        emit Swept(s.to, payee, n);
    }

    function _checkSig(bytes32 digest, bytes calldata sig) private view {
        if (sig.length != 65) revert BadSignature();
        bytes32 r = bytes32(sig[0:32]);
        bytes32 ss = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (v < 27) v += 27;
        if (uint256(ss) > HALF_N) revert BadSignature();
        address got = ecrecover(digest, v, r, ss);
        // EIP-8151 direction: reject once this account has raw code that is not a 7702 designator.
        if (got == address(0) || got != address(this) || !_ecdsaCodeOk(got)) revert BadSignature();
    }

    /// @dev True when raw code is empty or exactly `0xef0100 || delegate` (EIP-7702). Does not follow the delegate.
    function _ecdsaCodeOk(address a) private view returns (bool) {
        bytes memory c = a.code;
        if (c.length == 0) return true;
        if (c.length != 23) return false;
        bytes32 w;
        assembly {
            w := mload(add(c, 32))
        }
        return bytes3(w) == 0xef0100;
    }

    function _transfer(address token, address to, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool))) || token.code.length == 0) revert TransferFailed(token);
    }

    function _sendEth(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed(address(0));
    }
}
