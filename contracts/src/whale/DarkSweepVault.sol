// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20Minimal} from "./IERC5564Announcer.sol";

/// @title DarkSweepVault
/// @notice Non-custodial ERC-5564 stealth receive & EIP-7702 gasless Dark-Sweep vault.
///         Supports dual finish (relayer or own-wallet direct sweep), explicit EIP-7702
///         delegated EOA (0xef0100) preservation, whitelisted institutional vault routing,
///         safe non-standard ERC-20 handling (including void-return tokens like USDT),
///         fork-safe EIP-712 domain separation, and unconditional non-custodial rescue.
contract DarkSweepVault {
    bytes32 public constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant SWEEP_ORDER_TYPEHASH = keccak256(
        "SweepOrder(address stealth,address token,address destination,uint256 amount,uint256 maxRelayerFee,uint256 nonce,uint256 deadline,bool requireWhitelistedVault)"
    );
    uint256 private constant HALF_CURVE_ORDER =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    uint256 private immutable INITIAL_CHAIN_ID;
    bytes32 private immutable INITIAL_DOMAIN_SEPARATOR;
    address public immutable policyAdmin;

    uint256 private _locked = 1;

    /// @notice Non-custodial per-stealth accounting (token == address(0) for native ETH)
    mapping(address stealth => mapping(address token => uint256 balance)) public stealthBalances;
    /// @notice Monotonic per-stealth nonce for replay protection
    mapping(address stealth => uint256 nonce) public nonces;
    /// @notice Institutional whitelist for cold storage / DeFi vaults
    mapping(address vault => bool allowed) public whitelistedVaults;
    /// @notice Total tracked ETH liability across all stealth accounts
    uint256 public totalEthTracked;

    struct SweepOrder {
        address stealth;
        address token;
        address destination;
        uint256 amount;
        uint256 maxRelayerFee;
        uint256 nonce;
        uint256 deadline;
        bool requireWhitelistedVault;
    }

    event StealthDeposited(
        address indexed stealth,
        address indexed token,
        uint256 amount,
        bytes32 indexed announcementRef
    );
    event DarkSwept(
        address indexed stealth,
        address indexed token,
        address indexed destination,
        uint256 netAmount,
        uint256 relayerFee,
        address relayer,
        uint256 nonce
    );
    event DirectSwept(address indexed stealth, address indexed token, address indexed destination, uint256 amount);
    event Rescued(address indexed stealth, address indexed token, address indexed to, uint256 amount);
    event VaultWhitelistUpdated(address indexed vault, bool allowed);

    error Reentrancy();
    error Unauthorized();
    error Expired();
    error InvalidNonce();
    error InvalidSignature();
    error InsufficientBalance();
    error FeeExceedsMax();
    error FeeExceedsAmount();
    error DestinationNotWhitelisted();
    error ZeroAddress();
    error ZeroAmount();
    error EthTransferFailed();
    error Erc20TransferFailed();
    error TokenNotContract();
    error UnsupportedAccountCode();

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    constructor(address _policyAdmin) {
        if (_policyAdmin == address(0)) revert ZeroAddress();
        policyAdmin = _policyAdmin;
        INITIAL_CHAIN_ID = block.chainid;
        INITIAL_DOMAIN_SEPARATOR = _computeDomainSeparator();
    }

    /// @notice Fork-safe EIP-712 domain separator.
    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == INITIAL_CHAIN_ID ? INITIAL_DOMAIN_SEPARATOR : _computeDomainSeparator();
    }

    function _computeDomainSeparator() internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                keccak256("DarkSweepVault"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
    }

    /// @notice Explicitly preserves both plain EOAs and EIP-7702 delegated EOAs (0xef0100 + 20-byte delegate).
    function isEoaOrDelegated7702(address account) public view returns (bool) {
        bytes memory code = account.code;
        if (code.length == 0) return true;
        if (code.length == 23 && code[0] == 0xef && code[1] == 0x01 && code[2] == 0x00) {
            return true;
        }
        return false;
    }

    function setWhitelistedVault(address vault, bool allowed) external {
        if (msg.sender != policyAdmin) revert Unauthorized();
        if (vault == address(0)) revert ZeroAddress();
        whitelistedVaults[vault] = allowed;
        emit VaultWhitelistUpdated(vault, allowed);
    }

    /// @notice Deposit native ETH credited to an ERC-5564 stealth address.
    function depositEthForStealth(address stealth, bytes32 announcementRef) external payable nonReentrant {
        if (stealth == address(0)) revert ZeroAddress();
        if (msg.value == 0) revert ZeroAmount();
        stealthBalances[stealth][address(0)] += msg.value;
        totalEthTracked += msg.value;
        emit StealthDeposited(stealth, address(0), msg.value, announcementRef);
    }

    /// @notice Deposit ERC-20 tokens from msg.sender credited to an ERC-5564 stealth address.
    ///         Uses balance-delta accounting and supports void-return ERC-20 tokens (e.g. USDT).
    function depositErc20ForStealth(
        address stealth,
        address token,
        uint256 amount,
        bytes32 announcementRef
    ) external nonReentrant {
        if (stealth == address(0) || token == address(0)) revert ZeroAddress();
        if (token.code.length == 0) revert TokenNotContract();
        if (amount == 0) revert ZeroAmount();

        // Guarded by nonReentrant; balance-delta accounting is intentional for fee-on-transfer tokens.
        uint256 beforeBal = IERC20Minimal(token).balanceOf(address(this));
        // slither-disable-next-line reentrancy-balance
        _safeTransferFrom(token, msg.sender, address(this), amount);
        uint256 afterBal = IERC20Minimal(token).balanceOf(address(this));
        // slither-disable-next-line reentrancy-balance
        if (afterBal <= beforeBal) revert ZeroAmount();
        uint256 received = afterBal - beforeBal;

        stealthBalances[stealth][token] += received;
        emit StealthDeposited(stealth, token, received, announcementRef);
    }

    function hashSweepOrder(SweepOrder calldata order) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                SWEEP_ORDER_TYPEHASH,
                order.stealth,
                order.token,
                order.destination,
                order.amount,
                order.maxRelayerFee,
                order.nonce,
                order.deadline,
                order.requireWhitelistedVault
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
    }

    function _verifySweepSig(SweepOrder calldata order, uint8 v, bytes32 r, bytes32 s) internal view {
        if (uint256(s) > HALF_CURVE_ORDER || (v != 27 && v != 28)) {
            revert InvalidSignature();
        }
        address recovered = ecrecover(hashSweepOrder(order), v, r, s);
        if (recovered == address(0) || recovered != order.stealth) revert InvalidSignature();
    }

    /// @notice Relayer-submitted gasless Dark-Sweep from a stealth address (zero ETH needed on stealth).
    function sweepViaRelayer(
        SweepOrder calldata order,
        uint256 actualRelayerFee,
        address relayerFeeRecipient,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant {
        if (block.timestamp > order.deadline) revert Expired();
        if (order.stealth == address(0) || order.destination == address(0) || relayerFeeRecipient == address(0)) {
            revert ZeroAddress();
        }
        if (order.amount == 0) revert ZeroAmount();
        if (!isEoaOrDelegated7702(order.stealth)) revert UnsupportedAccountCode();
        if (order.requireWhitelistedVault && !whitelistedVaults[order.destination]) {
            revert DestinationNotWhitelisted();
        }
        if (actualRelayerFee > order.maxRelayerFee) revert FeeExceedsMax();
        if (actualRelayerFee > order.amount) revert FeeExceedsAmount();
        if (order.nonce != nonces[order.stealth]) revert InvalidNonce();

        _verifySweepSig(order, v, r, s);

        uint256 bal = stealthBalances[order.stealth][order.token];
        if (bal < order.amount) revert InsufficientBalance();

        nonces[order.stealth] = order.nonce + 1;
        stealthBalances[order.stealth][order.token] = bal - order.amount;
        if (order.token == address(0)) {
            totalEthTracked -= order.amount;
        }

        uint256 netAmount = order.amount - actualRelayerFee;
        emit DarkSwept(
            order.stealth,
            order.token,
            order.destination,
            netAmount,
            actualRelayerFee,
            relayerFeeRecipient,
            order.nonce
        );

        _payout(order.token, order.destination, netAmount);
        if (actualRelayerFee > 0) {
            _payout(order.token, relayerFeeRecipient, actualRelayerFee);
        }
    }

    /// @notice Dual-finish own-wallet fallback: stealth owner sweeps directly with zero relayer fee.
    function sweepDirect(address token, address destination, uint256 amount) external nonReentrant {
        if (destination == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        uint256 bal = stealthBalances[msg.sender][token];
        if (bal < amount) revert InsufficientBalance();

        stealthBalances[msg.sender][token] = bal - amount;
        if (token == address(0)) {
            totalEthTracked -= amount;
        }
        emit DirectSwept(msg.sender, token, destination, amount);
        _payout(token, destination, amount);
    }

    /// @notice Unconditional non-custodial rescue by stealth owner (never blocked by policyAdmin or relayers).
    function rescue(address token, address to, uint256 amount) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        uint256 bal = stealthBalances[msg.sender][token];
        if (bal < amount) revert InsufficientBalance();

        stealthBalances[msg.sender][token] = bal - amount;
        if (token == address(0)) {
            totalEthTracked -= amount;
        }
        emit Rescued(msg.sender, token, to, amount);
        _payout(token, to, amount);
    }

    function _payout(address token, address to, uint256 amount) internal {
        if (amount == 0) return;
        if (token == address(0)) {
            // Only called after CEI state updates in nonReentrant functions authenticated by msg.sender or EIP-712 stealth signature.
            // slither-disable-next-line arbitrary-send-eth
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert EthTransferFailed();
        } else {
            _safeTransfer(token, to, amount);
        }
    }

    function _safeTransfer(address token, address to, uint256 amount) internal {
        if (token.code.length == 0) revert TokenNotContract();
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Minimal.transfer, (to, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert Erc20TransferFailed();
    }

    function _safeTransferFrom(address token, address from, address to, uint256 amount) internal {
        if (token.code.length == 0) revert TokenNotContract();
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Minimal.transferFrom, (from, to, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert Erc20TransferFailed();
    }
}
