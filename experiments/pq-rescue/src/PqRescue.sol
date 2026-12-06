// SPDX-License-Identifier: MIT
pragma solidity =0.8.28;

/// ERC-1167 minimal clone, CREATE2. Same bytes as OpenZeppelin Clones v5 (cloneDeterministic, predict).
library Clones {
    function cloneDeterministic(address implementation, bytes32 salt) internal returns (address instance) {
        assembly ("memory-safe") {
            mstore(0x00, or(shr(0xe8, shl(0x60, implementation)), 0x3d602d80600a3d3981f3363d3d373d3d3d363d73000000))
            mstore(0x20, or(shl(0x78, implementation), 0x5af43d82803e903d91602b57fd5bf3))
            instance := create2(0, 0x09, 0x37, salt)
        }
        require(instance != address(0), "clone failed");
    }

    function predictDeterministicAddress(address implementation, bytes32 salt) internal view returns (address predicted) {
        address deployer = address(this);
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(add(ptr, 0x38), deployer)
            mstore(add(ptr, 0x24), 0x5af43d82803e903d91602b57fd5bf3ff)
            mstore(add(ptr, 0x14), implementation)
            mstore(ptr, 0x3d602d80600a3d3981f3363d3d373d3d3d363d73)
            mstore(add(ptr, 0x58), salt)
            mstore(add(ptr, 0x78), keccak256(add(ptr, 0x0c), 0x37))
            predicted := and(keccak256(add(ptr, 0x43), 0x55), 0xffffffffffffffffffffffffffffffffffffffff)
        }
    }
}

/// Research prototype, NOT for funds. Unreviewed. Local Sepolia fork only.
///
/// Layer B of the PQ spend plan: a post-quantum rescue path for an ERC-5564 stealth payment.
///
/// Binding (the part the glaux note left open):
///   E      = the ERC-5564 / ERC-8441 scheme 3 one-time stealth address (announced as usual).
///   R      = the recipient's ERC-6538 registrant, which also holds an ERC-8810 entry (alg, commitment).
///   blind  = keccak256("eph.pqrescue.blind.v0" || ss), ss = the scheme 3 hybrid payment secret.
///   bind   = keccak256(abi.encode(BIND_TAG, R, blind))
///   V      = CREATE2(factory, salt = keccak256(abi.encode(E, bind)), ERC-1167 clone of PqRescueVault)
/// The sender pays V instead of E. V's address commits to (E, R) forever, so whoever holds E's secp256k1
/// key cannot point V at another PQ key: a different R or bind is a different address with no funds. The PQ
/// key itself is read from R's ERC-8810 entry, which ECDSA can never change after the first write (rotation
/// needs a hash secret). An observer cannot tell V belongs to E or R without ss.

interface ISlhVerifier {
    function verifyPure(bytes calldata pk, bytes calldata ctx, bytes calldata m, bytes calldata sig)
        external
        view
        returns (bool);
}

interface IPQRecoveryRegistry {
    struct Entry {
        bytes32 commitment;
        bytes32 rotationHash;
        uint64 registeredAt;
        uint64 updatedAt;
        uint32 nonce;
        uint8 alg;
        bool keyAuthorized;
        uint64 contestedAt;
    }

    function entryOf(address account) external view returns (Entry memory);
}

/// @notice Public, permissionless "secp256k1 is broken" signal. The address is derived in the constructor
/// from a nothing-up-my-sleeve point, so nobody knows its private key. Anyone who can produce an ECDSA
/// signature for it has broken secp256k1, and tripping is one-way. A silent attacker will not trip it, which
/// is why the vault's safety does not depend on it alone (see README, assumptions).
contract QuantumCanary {
    uint256 private constant P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f;
    bytes32 public constant SEED_TAG = keccak256("eph.pqrescue.canary.nums.v0");
    bytes32 public constant TRIP_TAG = keccak256("eph.pqrescue.canary.trip.v0");

    address public immutable NUMS;
    uint64 public trippedAt;

    event Tripped(address indexed by, uint64 at);

    constructor() {
        uint256 x = uint256(SEED_TAG) % P;
        uint256 y;
        for (;;) {
            uint256 rhs = addmod(mulmod(mulmod(x, x, P), x, P), 7, P);
            y = _modexp(rhs, (P + 1) / 4);
            if (mulmod(y, y, P) == rhs) break;
            x = addmod(x, 1, P);
        }
        if (y & 1 == 1) y = P - y; // even y, fixed convention
        NUMS = address(uint160(uint256(keccak256(abi.encodePacked(x, y)))));
    }

    function tripDigest() public view returns (bytes32) {
        return keccak256(abi.encode(TRIP_TAG, block.chainid, address(this)));
    }

    function trip(uint8 v, bytes32 r, bytes32 s) external {
        address who = ecrecover(tripDigest(), v, r, s);
        require(who != address(0) && who == NUMS, "not a break");
        if (trippedAt == 0) {
            trippedAt = uint64(block.timestamp);
            emit Tripped(msg.sender, trippedAt);
        }
    }

    function _modexp(uint256 b, uint256 e) private view returns (uint256 r) {
        assembly {
            let p := mload(0x40)
            mstore(p, 0x20)
            mstore(add(p, 0x20), 0x20)
            mstore(add(p, 0x40), 0x20)
            mstore(add(p, 0x60), b)
            mstore(add(p, 0x80), e)
            mstore(add(p, 0xa0), P)
            if iszero(staticcall(gas(), 0x05, p, 0xc0, p, 0x20)) { revert(0, 0) }
            r := mload(p)
        }
    }
}

/// @notice One per stealth payment, deployed lazily (counterfactual until the first sweep).
contract PqRescueVault {
    /// Not assigned by any EIP-7932 document yet. Experimental tag for Pure SLH-DSA-SHA2-128s, 32 byte pk.
    uint8 public constant ALG_SLH_DSA_SHA2_128S = 0x51;
    bytes32 public constant SWEEP_TAG = keccak256("eph.pqrescue.sweep.v0");

    ISlhVerifier public immutable VERIFIER;
    IPQRecoveryRegistry public immutable REGISTRY;
    QuantumCanary public immutable CANARY;
    address public immutable FACTORY;

    address public stealth; // E
    bytes32 public bind; // keccak256(abi.encode(BIND_TAG, R, blind))
    uint256 public nonce;

    error AlreadyInit();
    error NotFactory();
    error EcdsaDisabled();
    error BadBinding();
    error BadKey();
    error RegisteredTooLate();
    error BadSignature();
    error SendFailed();

    event Swept(address indexed to, uint256 eth, uint256 nonce, bool pq);

    constructor(ISlhVerifier verifier, IPQRecoveryRegistry registry, QuantumCanary canary) {
        VERIFIER = verifier;
        REGISTRY = registry;
        CANARY = canary;
        FACTORY = msg.sender;
        stealth = address(1); // the implementation itself can never be initialized
    }

    receive() external payable {}

    function init(address e, bytes32 b) external {
        if (msg.sender != FACTORY) revert NotFactory();
        if (stealth != address(0)) revert AlreadyInit();
        stealth = e;
        bind = b;
    }

    function intent(address to, address[] calldata tokens, uint256 n) public view returns (bytes32) {
        return keccak256(abi.encode(SWEEP_TAG, block.chainid, address(this), n, to, keccak256(abi.encode(tokens))));
    }

    /// @notice Everyday path: the one-time secp256k1 key signs the sweep. Off once the canary trips.
    function ecdsaSweep(address payable to, address[] calldata tokens, uint8 v, bytes32 r, bytes32 s) external {
        if (CANARY.trippedAt() != 0) revert EcdsaDisabled();
        uint256 n = nonce;
        address who = ecrecover(intent(to, tokens, n), v, r, s);
        if (who == address(0) || who != stealth) revert BadSignature();
        nonce = n + 1;
        _sweep(to, tokens, n, false);
    }

    /// @notice Rescue path: only the holder of the PQ key committed in R's ERC-8810 entry can sweep.
    /// @param recipient R, revealed only now. @param blind the per-payment blinder from ss.
    function pqSweep(
        address recipient,
        bytes32 blind,
        bytes calldata pk,
        address payable to,
        address[] calldata tokens,
        bytes calldata sig
    ) external {
        if (keccak256(abi.encode(keccak256("eph.pqrescue.bind.v0"), recipient, blind)) != bind) revert BadBinding();
        IPQRecoveryRegistry.Entry memory e = REGISTRY.entryOf(recipient);
        if (e.alg != ALG_SLH_DSA_SHA2_128S || pk.length != 32) revert BadKey();
        if (keccak256(abi.encodePacked(e.alg, pk)) != e.commitment) revert BadKey();
        uint64 tripped = CANARY.trippedAt();
        // After a public break, an entry first written after the break is not trusted (it could be forged).
        if (tripped != 0 && e.registeredAt >= tripped) revert RegisteredTooLate();
        uint256 n = nonce;
        bytes memory m = abi.encodePacked(intent(to, tokens, n));
        if (!VERIFIER.verifyPure(pk, "", m, sig)) revert BadSignature();
        nonce = n + 1;
        _sweep(to, tokens, n, true);
    }

    function _sweep(address payable to, address[] calldata tokens, uint256 n, bool pq) private {
        for (uint256 i; i < tokens.length; ++i) {
            address t = tokens[i];
            (bool okb, bytes memory rb) = t.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
            if (!okb || rb.length < 32) revert SendFailed();
            uint256 bal = abi.decode(rb, (uint256));
            if (bal == 0) continue;
            (bool okt, bytes memory rt) = t.call(abi.encodeWithSelector(0xa9059cbb, to, bal));
            if (!okt || (rt.length != 0 && !abi.decode(rt, (bool)))) revert SendFailed();
        }
        uint256 amount = address(this).balance;
        if (amount != 0) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert SendFailed();
        }
        emit Swept(to, amount, n, pq);
    }
}

contract PqRescueFactory {
    bytes32 public constant BIND_TAG = keccak256("eph.pqrescue.bind.v0");
    PqRescueVault public immutable IMPL;

    event Deployed(address indexed vault);

    constructor(ISlhVerifier verifier, IPQRecoveryRegistry registry, QuantumCanary canary) {
        IMPL = new PqRescueVault(verifier, registry, canary);
    }

    function bindOf(address recipient, bytes32 blind) public pure returns (bytes32) {
        return keccak256(abi.encode(BIND_TAG, recipient, blind));
    }

    function saltOf(address e, bytes32 b) public pure returns (bytes32) {
        return keccak256(abi.encode(e, b));
    }

    function vaultOf(address e, bytes32 b) public view returns (address) {
        return Clones.predictDeterministicAddress(address(IMPL), saltOf(e, b));
    }

    /// @notice Anyone may deploy; the address fixes (E, bind), so a deployer cannot change the binding.
    function deploy(address e, bytes32 b) public returns (PqRescueVault v) {
        address a = vaultOf(e, b);
        if (a.code.length == 0) {
            a = Clones.cloneDeterministic(address(IMPL), saltOf(e, b));
            PqRescueVault(payable(a)).init(e, b);
            emit Deployed(a);
        }
        return PqRescueVault(payable(a));
    }
}
