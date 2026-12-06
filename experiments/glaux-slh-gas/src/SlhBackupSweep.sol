// SPDX-License-Identifier: MIT
pragma solidity =0.8.28;

interface ISlhVerifier {
    function verifyPure(bytes calldata pk, bytes calldata ctx, bytes calldata m, bytes calldata sig)
        external
        view
        returns (bool);
}

/// @title SlhBackupSweep (measurement prototype, NOT for funds)
/// @notice Sketch of a dormant post-quantum backup spend path for an EIP-7702 receive delegate.
/// The stealth EOA delegates to this code, commits `keccak256(slhPublicKey)` once, and keeps it dormant.
/// If secp256k1 is ever broken, anyone can submit `pqSweep` with an SLH-DSA-SHA2-128s signature over
/// the sweep intent; the funds move to `to`. `ecdsaSweep` exists only as a gas baseline.
/// @dev Runs in the EOA context. Storage is namespaced to avoid colliding with other delegates.
/// Open design questions (not solved here): where the commitment comes from for a one-time stealth
/// address, and how the SLH-DSA key is derived and backed up. Not audited, local fork only.
contract SlhBackupSweep {
    ISlhVerifier public immutable VERIFIER;

    bytes32 private constant RESERVE_SLOT = keccak256("eph.slhbackup.reserve.v0");
    bytes32 private constant NONCE_SLOT = keccak256("eph.slhbackup.nonce.v0");

    error NotSelf();
    error NoReserve();
    error BadKey();
    error BadSignature();
    error SendFailed();

    event PqSwept(address indexed to, uint256 amount, uint256 nonce);

    constructor(address verifier) {
        VERIFIER = ISlhVerifier(verifier);
    }

    receive() external payable {}

    /// @notice Commit the fingerprint of the SLH-DSA key. Only the account itself (classical key) can call.
    function setReserve(bytes32 fingerprint) external {
        if (msg.sender != address(this)) revert NotSelf();
        bytes32 slot = RESERVE_SLOT;
        assembly { sstore(slot, fingerprint) }
    }

    function intent(address to, uint256 nonce) public view returns (bytes32) {
        return keccak256(abi.encode("SLH_BACKUP_SWEEP_V0", block.chainid, address(this), nonce, to));
    }

    /// @notice Sweep the whole ETH balance to `to`, authorized by an SLH-DSA signature over `intent`.
    function pqSweep(bytes calldata pk, address payable to, bytes calldata sig) external {
        bytes32 rs = RESERVE_SLOT;
        bytes32 ns = NONCE_SLOT;
        bytes32 reserve;
        uint256 nonce;
        assembly {
            reserve := sload(rs)
            nonce := sload(ns)
        }
        if (reserve == bytes32(0)) revert NoReserve();
        if (keccak256(pk) != reserve) revert BadKey();
        bytes memory m = abi.encodePacked(intent(to, nonce));
        // A revert or a false result from the verifier is a failure, never a valid signature.
        if (!VERIFIER.verifyPure(pk, "", m, sig)) revert BadSignature();
        assembly { sstore(ns, add(nonce, 1)) }
        uint256 amount = address(this).balance;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert SendFailed();
        emit PqSwept(to, amount, nonce);
    }

    /// @notice Baseline only: the same sweep authorized by an ECDSA signature of the account key.
    function ecdsaSweep(address payable to, uint8 v, bytes32 r, bytes32 s) external {
        bytes32 ns = NONCE_SLOT;
        uint256 nonce;
        assembly { nonce := sload(ns) }
        if (ecrecover(intent(to, nonce), v, r, s) != address(this)) revert BadSignature();
        assembly { sstore(ns, add(nonce, 1)) }
        uint256 amount = address(this).balance;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert SendFailed();
        emit PqSwept(to, amount, nonce);
    }
}

/// @notice Gas probe: runs one STATICCALL and reports the gas it consumed (execution only, no calldata intrinsic).
contract GasProbe {
    function measure(address target, bytes calldata data) external view returns (bool ok, uint256 gasUsed, uint256 retWord) {
        uint256 g0 = gasleft();
        bytes memory ret;
        (ok, ret) = target.staticcall(data);
        gasUsed = g0 - gasleft();
        if (ret.length >= 32) retWord = abi.decode(ret, (uint256));
    }
}
