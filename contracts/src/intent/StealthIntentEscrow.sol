// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface IFillProofVerifier {
    function verifyFillProof(
        bytes32 intentId,
        uint256 targetChainId,
        address stealthAddress,
        bytes32 ephemeralPubKeyHash,
        uint256 minTargetAmount,
        address solver,
        bytes calldata proof
    ) external view returns (bool);
}

/// @title StealthIntentEscrow
/// @notice Origin-chain escrow for cross-chain private intents targeting an ERC-5564 stealth address.
///         Uses pull-based accounting for slashed solver bonds so a reverting payer contract
///         can never grief or block honest solver settlement.
contract StealthIntentEscrow {
    enum IntentStatus {
        NONE,
        OPEN,
        CLAIMED,
        SETTLED,
        REFUNDED
    }

    struct Intent {
        address payer;
        uint256 targetChainId;
        address stealthAddress;
        bytes32 ephemeralPubKeyHash;
        uint256 originAmount;
        uint256 minTargetAmount;
        uint64 deadline;
        uint64 claimExpiry;
        address claimedSolver;
        uint256 solverBond;
        IntentStatus status;
    }

    /// @notice Window after `deadline` during which a solver that filled on the target chain at or before
    ///         `deadline` can still land its cross-chain settlement proof. `refundExpired` is locked until it ends.
    uint64 public constant SETTLEMENT_GRACE_PERIOD = 1 days;

    IFillProofVerifier public immutable verifier;
    uint256 public immutable minSolverBond;

    mapping(bytes32 intentId => Intent) public intents;
    mapping(address recipient => uint256 amount) public pendingWithdrawals;
    uint256 public nextNonce;
    /// @notice Total ETH owed by this contract across open/claimed intents, active solver bonds, and pending withdrawals.
    uint256 public totalLockedEth;

    uint256 private _locked = 1;

    event IntentOpened(
        bytes32 indexed intentId,
        address indexed payer,
        uint256 indexed targetChainId,
        address stealthAddress,
        bytes32 ephemeralPubKeyHash,
        uint256 originAmount,
        uint256 minTargetAmount,
        uint64 deadline
    );
    event IntentClaimed(bytes32 indexed intentId, address indexed solver, uint256 bond, uint64 claimExpiry);
    event IntentSettled(bytes32 indexed intentId, address indexed solver, uint256 payout, uint256 slashedBondCredited);
    event IntentRefunded(bytes32 indexed intentId, address indexed payer, uint256 refundAmount, uint256 slashedBond);
    event PendingCredited(address indexed recipient, uint256 amount);
    event PendingWithdrawn(address indexed recipient, address indexed to, uint256 amount);

    error Reentrancy();
    error ZeroAddress();
    error ZeroAmount();
    error InvalidTargetChain();
    error InvalidDeadline();
    error InvalidClaimWindow();
    error InvalidStatus();
    error InsufficientBond();
    error NotExpired();
    error SettlementWindowClosed();
    error InvalidFillProof();
    error UnauthorizedSolver();
    error EthTransferFailed();

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    constructor(IFillProofVerifier _verifier, uint256 _minSolverBond) {
        if (address(_verifier) == address(0)) revert ZeroAddress();
        verifier = _verifier;
        minSolverBond = _minSolverBond;
    }

    function openEthIntent(
        uint256 targetChainId,
        address stealthAddress,
        bytes32 ephemeralPubKeyHash,
        uint256 minTargetAmount,
        uint64 deadline
    ) external payable nonReentrant returns (bytes32 intentId) {
        if (targetChainId == 0 || targetChainId == block.chainid) revert InvalidTargetChain();
        if (stealthAddress == address(0) || ephemeralPubKeyHash == bytes32(0)) revert ZeroAddress();
        if (msg.value == 0 || minTargetAmount == 0) revert ZeroAmount();
        if (deadline <= block.timestamp) revert InvalidDeadline();

        uint256 nonce = nextNonce++;
        intentId = keccak256(
            abi.encode(
                block.chainid,
                address(this),
                msg.sender,
                nonce,
                targetChainId,
                stealthAddress,
                ephemeralPubKeyHash
            )
        );

        intents[intentId] = Intent({
            payer: msg.sender,
            targetChainId: targetChainId,
            stealthAddress: stealthAddress,
            ephemeralPubKeyHash: ephemeralPubKeyHash,
            originAmount: msg.value,
            minTargetAmount: minTargetAmount,
            deadline: deadline,
            claimExpiry: 0,
            claimedSolver: address(0),
            solverBond: 0,
            status: IntentStatus.OPEN
        });
        totalLockedEth += msg.value;

        emit IntentOpened(
            intentId,
            msg.sender,
            targetChainId,
            stealthAddress,
            ephemeralPubKeyHash,
            msg.value,
            minTargetAmount,
            deadline
        );
    }

    function claimIntent(bytes32 intentId, uint64 claimWindow) external payable nonReentrant {
        Intent storage it = intents[intentId];
        if (it.status != IntentStatus.OPEN) revert InvalidStatus();
        if (block.timestamp >= it.deadline) revert InvalidDeadline();
        if (claimWindow == 0) revert InvalidClaimWindow();
        if (msg.value < minSolverBond) revert InsufficientBond();

        uint256 exp256 = block.timestamp + uint256(claimWindow);
        uint64 exp = exp256 > it.deadline ? it.deadline : uint64(exp256);

        it.status = IntentStatus.CLAIMED;
        it.claimedSolver = msg.sender;
        it.solverBond = msg.value;
        it.claimExpiry = exp;
        totalLockedEth += msg.value;

        emit IntentClaimed(intentId, msg.sender, msg.value, exp);
    }

    function settleIntent(bytes32 intentId, address solver, bytes calldata proof) external nonReentrant {
        Intent storage it = intents[intentId];
        if (it.status != IntentStatus.OPEN && it.status != IntentStatus.CLAIMED) revert InvalidStatus();
        if (solver == address(0)) revert ZeroAddress();
        // Settlement stays open through the grace period that follows `deadline`, and closes exactly when
        // `refundExpired` opens, so a refund can never race an in-flight settlement proof.
        if (block.timestamp >= refundAfter(it.deadline)) revert SettlementWindowClosed();
        if (it.status == IntentStatus.CLAIMED && solver != it.claimedSolver && block.timestamp < it.claimExpiry) {
            revert UnauthorizedSolver();
        }

        bool valid = verifier.verifyFillProof(
            intentId,
            it.targetChainId,
            it.stealthAddress,
            it.ephemeralPubKeyHash,
            it.minTargetAmount,
            solver,
            proof
        );
        if (!valid) revert InvalidFillProof();

        uint256 payout = it.originAmount;
        uint256 bond = it.solverBond;
        bool isClaimed = it.status == IntentStatus.CLAIMED;
        uint256 bondRefund = (isClaimed && solver == it.claimedSolver) ? bond : 0;
        uint256 slashToPayer = (isClaimed && solver != it.claimedSolver) ? bond : 0;
        address payer = it.payer;

        it.status = IntentStatus.SETTLED;
        it.solverBond = 0;

        uint256 solverTotal = payout + bondRefund;
        totalLockedEth -= solverTotal;

        if (slashToPayer > 0) {
            // Pull-based credit so a reverting payer contract cannot DoS honest solver settlement.
            pendingWithdrawals[payer] += slashToPayer;
            emit PendingCredited(payer, slashToPayer);
        }

        emit IntentSettled(intentId, solver, solverTotal, slashToPayer);
        _sendEth(solver, solverTotal);
    }

    function refundExpired(bytes32 intentId) external nonReentrant {
        Intent storage it = intents[intentId];
        if (it.status != IntentStatus.OPEN && it.status != IntentStatus.CLAIMED) revert InvalidStatus();
        if (block.timestamp < refundAfter(it.deadline)) revert NotExpired();

        uint256 refundAmt = it.originAmount;
        uint256 slashedBond = it.solverBond;
        address payer = it.payer;
        uint256 total = refundAmt + slashedBond;

        it.status = IntentStatus.REFUNDED;
        it.solverBond = 0;

        emit IntentRefunded(intentId, payer, refundAmt, slashedBond);

        // Guarded by nonReentrant; pull-based fallback credits payer if direct ETH push reverts.
        // slither-disable-next-line arbitrary-send-eth
        (bool ok,) = payer.call{value: total}("");
        if (ok) {
            totalLockedEth -= total;
        } else {
            // Fallback to pull credit if payer cannot receive ETH directly.
            pendingWithdrawals[payer] += total;
            emit PendingCredited(payer, total);
        }
    }

    /// @notice First timestamp at which `refundExpired` may be called for an intent with `deadline`.
    /// @dev Widened to uint256 so a `deadline` near type(uint64).max cannot overflow the grace addition.
    function refundAfter(uint64 deadline) public pure returns (uint256) {
        return uint256(deadline) + SETTLEMENT_GRACE_PERIOD;
    }

    /// @notice Withdraws slashed bonds or fallback refunds to a caller-chosen recipient.
    function withdrawPending(address to) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 amount = pendingWithdrawals[msg.sender];
        if (amount == 0) revert ZeroAmount();

        pendingWithdrawals[msg.sender] = 0;
        totalLockedEth -= amount;

        emit PendingWithdrawn(msg.sender, to, amount);
        _sendEth(to, amount);
    }

    function _sendEth(address to, uint256 amount) internal {
        if (amount == 0) return;
        // Only called after CEI state updates in nonReentrant settleIntent (proof-verified) and withdrawPending (msg.sender balance).
        // slither-disable-next-line arbitrary-send-eth
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert EthTransferFailed();
    }
}
