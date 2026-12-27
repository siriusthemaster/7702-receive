// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface IERC20Transfer {
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

/// @title LeanSphincsOwner7702Base
/// @notice EIP-7702 delegate for a one-time stealth EOA whose spending owner is a leanSPHINCS key instead of the
/// account's secp256k1 key. The EOA's ECDSA key names the owner once (claim key = keccak256(pk), the EIP-8141
/// rule); from then on only a leanSPHINCS signature checked by a codehash-pinned verifier can sweep or rotate.
///
/// Verifier pin: the verifier is called only while EXTCODEHASH(VERIFIER) == VERIFIER_CODEHASH, both immutable, so
/// they are part of this contract's own runtime code hash (pin that hash with delegateGuard). On 11 Dec 2026 the
/// leanSPHINCS set at EIP-8141's 0x81a3 was replaced in place (ethereum-magicians.org/t/30775/6); with an
/// address-only reference every account would have started verifying a different scheme. Here a replaced verifier
/// makes every PQ call revert with VerifierCodeHashMismatch and funds stay put until the account is re-delegated.
/// A protocol precompile has no code and cannot be pinned by code hash, so the constructor refuses the empty and
/// zero hashes: this variant targets a verifier contract (devnet stand-in or app verifier) with the EIP-8141
/// input layout key(32) || msg(32) || pk || sig and a 32-byte 0/1 output.
///
/// What this does not do: it does not disable the EOA key at protocol level. Until EIP-7851 retires ECDSA
/// (0xef0101), the secp256k1 key can still send transactions from the EOA or re-delegate it. Use it together with
/// SETSELFDELEGATE where available.
///
/// Parameter set: one deployment, one parameter set (ethereum-magicians.org/t/30775/6). PK_LENGTH, SIG_LENGTH and
/// PARAM_SET are immutables, so they are part of the runtime code hash that delegateGuard pins. The default
/// LeanSphincsOwner7702 targets the 160-bit set of ethereum/lean-sphincs (b8baf1b, 20-byte hashes, 40-byte pk,
/// 6772-byte signature); LeanSphincsOwner7702Legacy144 keeps the 144-bit set (18-byte hashes, 36-byte pk,
/// 5646-byte signature, EIP-8141 at 0x81a3 today) as an explicit opt-in. The two use different owner slots, so a
/// claim key set under one set is never compared against a key of the other.
abstract contract LeanSphincsOwner7702Base {
    uint256 public immutable PK_LENGTH;
    uint256 public immutable SIG_LENGTH;
    uint256 public immutable INPUT_LENGTH;
    /// @notice keccak256 of the parameter set label, for example keccak256("leanSPHINCS:160-v1").
    bytes32 public immutable PARAM_SET;

    address public immutable VERIFIER;
    bytes32 public immutable VERIFIER_CODEHASH;

    bytes32 private immutable OWNER_SLOT;
    bytes32 private constant NONCE_SLOT = bytes32(uint256(keccak256("ephemeral.leansphincs7702.nonce")) - 1);
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant SET_OWNER_TYPEHASH = keccak256("SetPqOwner(bytes32 claimKey,uint256 nonce,uint256 deadline)");
    bytes32 public constant ROTATE_TYPEHASH = keccak256("RotatePqOwner(bytes32 claimKey,uint256 nonce,uint256 deadline)");
    bytes32 public constant SWEEP_TYPEHASH =
        keccak256("PqSweep(address to,address[] tokens,bool sweepEth,uint256 nonce,uint256 deadline)");

    struct PqSweep {
        address to;
        address[] tokens;
        bool sweepEth;
        uint256 nonce;
        uint256 deadline;
    }

    event PqOwnerSet(bytes32 indexed claimKey, uint256 nonce);
    event PqSwept(address indexed to, uint256 nonce);

    error BadVerifierPin();
    error VerifierCodeHashMismatch(bytes32 got, bytes32 pinned);
    error OwnerAlreadySet();
    error NoOwner();
    error ZeroClaimKey();
    error WrongOwnerKey();
    error BadLength();
    error BadPqSignature();
    error BadSignature();
    error BadNonce();
    error Expired();
    error TransferFailed(address token);

    constructor(
        address verifier,
        bytes32 verifierCodeHash,
        uint256 pkLength,
        uint256 sigLength,
        bytes32 paramSet,
        bytes32 ownerSlot
    ) {
        if (verifier == address(0) || verifierCodeHash == bytes32(0) || verifierCodeHash == keccak256("")) {
            revert BadVerifierPin();
        }
        VERIFIER = verifier;
        VERIFIER_CODEHASH = verifierCodeHash;
        PK_LENGTH = pkLength;
        SIG_LENGTH = sigLength;
        INPUT_LENGTH = 64 + pkLength + sigLength;
        PARAM_SET = paramSet;
        OWNER_SLOT = ownerSlot;
    }

    receive() external payable {}

    // ---------------------------------------------------------------- views

    function pqOwner() public view returns (bytes32 k) {
        bytes32 slot = OWNER_SLOT;
        assembly { k := sload(slot) }
    }

    function nonce() public view returns (uint256 n) {
        bytes32 slot = NONCE_SLOT;
        assembly { n := sload(slot) }
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("EphemeralLeanSphincsOwner"), keccak256("1"), block.chainid, address(this)));
    }

    function _digest(bytes32 structHash) private view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    function setOwnerDigest(bytes32 claimKey, uint256 n, uint256 deadline) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(SET_OWNER_TYPEHASH, claimKey, n, deadline)));
    }

    function rotateDigest(bytes32 claimKey, uint256 n, uint256 deadline) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(ROTATE_TYPEHASH, claimKey, n, deadline)));
    }

    function sweepDigest(PqSweep calldata s) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(SWEEP_TYPEHASH, s.to, keccak256(abi.encodePacked(s.tokens)), s.sweepEth, s.nonce, s.deadline)));
    }

    /// @notice True when the verifier's current runtime code is the pinned one.
    function verifierPinned() public view returns (bool) {
        return VERIFIER.codehash == VERIFIER_CODEHASH;
    }

    // ---------------------------------------------------------------- owner

    /// @notice One-time hand-over from the account's ECDSA key to a leanSPHINCS owner. Signed by the EOA key (any
    /// sponsor may submit) or a self-call. After this, ECDSA can no longer change the owner through this delegate.
    function setPqOwner(bytes32 claimKey, uint256 n, uint256 deadline, bytes calldata sig) external {
        if (pqOwner() != bytes32(0)) revert OwnerAlreadySet();
        if (claimKey == bytes32(0)) revert ZeroClaimKey();
        if (block.timestamp > deadline) revert Expired();
        _useNonce(n);
        if (msg.sender != address(this) && !_validEcdsa(setOwnerDigest(claimKey, n, deadline), sig)) revert BadSignature();
        _setOwner(claimKey, n);
    }

    /// @notice Rotate to a new leanSPHINCS key, signed by the current one.
    function rotatePqOwner(bytes32 newClaimKey, uint256 n, uint256 deadline, bytes calldata pk, bytes calldata pqSig) external {
        if (newClaimKey == bytes32(0)) revert ZeroClaimKey();
        if (block.timestamp > deadline) revert Expired();
        _useNonce(n);
        _verifyPq(rotateDigest(newClaimKey, n, deadline), pk, pqSig);
        _setOwner(newClaimKey, n);
    }

    // ---------------------------------------------------------------- sweep

    /// @notice Move listed tokens (full balance) and optionally all ETH to s.to, authorized by the leanSPHINCS owner.
    function pqSweep(PqSweep calldata s, bytes calldata pk, bytes calldata pqSig) external {
        if (block.timestamp > s.deadline) revert Expired();
        _useNonce(s.nonce);
        _verifyPq(sweepDigest(s), pk, pqSig);
        for (uint256 i; i < s.tokens.length; ++i) {
            uint256 bal = IERC20Transfer(s.tokens[i]).balanceOf(address(this));
            if (bal != 0) _transfer(s.tokens[i], s.to, bal);
        }
        if (s.sweepEth && address(this).balance != 0) {
            // slither-disable-next-line arbitrary-send-eth -- s.to is authorized by the leanSPHINCS owner via _verifyPq
            (bool ok,) = s.to.call{value: address(this).balance}("");
            if (!ok) revert TransferFailed(address(0));
        }
        emit PqSwept(s.to, s.nonce);
    }

    // ---------------------------------------------------------------- internals

    function _useNonce(uint256 n) private {
        uint256 cur = nonce();
        if (n != cur) revert BadNonce();
        bytes32 slot = NONCE_SLOT;
        assembly { sstore(slot, add(cur, 1)) }
    }

    function _setOwner(bytes32 claimKey, uint256 n) private {
        bytes32 slot = OWNER_SLOT;
        assembly { sstore(slot, claimKey) }
        emit PqOwnerSet(claimKey, n);
    }

    /// @dev Pin first (cheap, no call into unknown code), then lengths, claim key, and one staticcall whose output
    /// must be exactly the word 1.
    function _verifyPq(bytes32 digest, bytes calldata pk, bytes calldata sig) private view {
        bytes32 got = VERIFIER.codehash;
        if (got != VERIFIER_CODEHASH) revert VerifierCodeHashMismatch(got, VERIFIER_CODEHASH);
        bytes32 owner = pqOwner();
        if (owner == bytes32(0)) revert NoOwner();
        if (pk.length != PK_LENGTH || sig.length != SIG_LENGTH) revert BadLength();
        bytes32 key = keccak256(pk);
        if (key != owner) revert WrongOwnerKey();
        // slither-disable-next-line encode-packed-collision -- pk and sig lengths are strictly pinned to PK_LENGTH and SIG_LENGTH above
        (bool ok, bytes memory ret) = VERIFIER.staticcall(abi.encodePacked(key, digest, pk, sig));
        if (!ok || ret.length != 32 || abi.decode(ret, (uint256)) != 1) revert BadPqSignature();
    }

    function _validEcdsa(bytes32 digest, bytes calldata sig) private view returns (bool) {
        if (!_ecdsaCodeOk(address(this))) return false;
        if (sig.length != 65) return false;
        bytes32 r = bytes32(sig[0:32]);
        bytes32 ss = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (v < 27) v += 27;
        if (uint256(ss) > HALF_N) return false;
        address signer = ecrecover(digest, v, r, ss);
        return signer != address(0) && signer == address(this);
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
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(IERC20Transfer.transfer.selector, to, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool))) || token.code.length == 0) revert TransferFailed(token);
    }
}

/// @notice Default: the 160-bit leanSPHINCS set (ethereum/lean-sphincs b8baf1b, context "leanSPHINCS:160-v1"):
/// 20-byte PK.seed || 20-byte PK.root, 6772-byte signature. EIP-8141 has not assigned a verifier for this set yet,
/// so the verifier is a contract with the same key || msg || pk || sig layout, pinned by code hash.
contract LeanSphincsOwner7702 is LeanSphincsOwner7702Base {
    bytes32 public constant PARAM_SET_160 = keccak256("leanSPHINCS:160-v1");

    constructor(address verifier, bytes32 verifierCodeHash)
        LeanSphincsOwner7702Base(
            verifier,
            verifierCodeHash,
            40,
            6772,
            PARAM_SET_160,
            bytes32(uint256(keccak256("ephemeral.leansphincs7702.owner.160")) - 1)
        )
    {}
}

/// @notice Explicit opt-in for the older 144-bit set (EIP-8141 after EIPs PR 12912, 0x81a3 on devnets today):
/// 18-byte PK.seed || 18-byte PK.root, 5646-byte signature. Below the 160-bit target (Magicians 30775); use only
/// for keys made before the move.
contract LeanSphincsOwner7702Legacy144 is LeanSphincsOwner7702Base {
    bytes32 public constant PARAM_SET_144 = keccak256("leanSPHINCS:144-eip8141-pr12912");

    constructor(address verifier, bytes32 verifierCodeHash)
        LeanSphincsOwner7702Base(
            verifier,
            verifierCodeHash,
            36,
            5646,
            PARAM_SET_144,
            bytes32(uint256(keccak256("ephemeral.leansphincs7702.owner")) - 1)
        )
    {}
}
