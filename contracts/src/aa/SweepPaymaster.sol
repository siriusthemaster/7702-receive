// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {BasePaymaster} from "account-abstraction/core/BasePaymaster.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {_packValidationData} from "account-abstraction/core/Helpers.sol";
import {StealthSweepAccount} from "./StealthSweepAccount.sol";

interface IERC20PM {
    function balanceOf(address) external view returns (uint256);
}

/// @title SweepPaymaster (hardened)
/// @notice ERC-4337 v0.8 paymaster that only sponsors stealth sweeps, paid back in a fee token out of the swept funds.
///
/// Two op shapes are accepted, nothing else:
///  K. Smart account (Kernel v4 / ERC-7579): callData = execute(batch) with exactly
///     [MODULE.batchSweep(sender, ...), FEE_TOKEN.transfer(paymaster, fee)]. Fee is paid in-band.
///  S. One-time stealth EOA delegated (EIP-7702) to ACCOUNT_IMPL: callData = exit(Exit) with
///     reserveToken = FEE_TOKEN, reserveFor = this, reserveAmount >= fee. exit() approves the reserve
///     before running the sweep in a try/catch self-call, and the paymaster pulls `fee` in postOp, also
///     when the sweep failed. (Approving in validation would break ERC-7562 storage rules.)
///
/// paymasterAndData = paymaster(20) | pmVerificationGas(16) | pmPostOpGas(16)
///                  | feeToken(20) | fee(32) | validUntil(6) | validAfter(6) | signature(65, only if SIGNER != 0)
///
/// Hardening:
///  - Per-sweep limits: maxCost <= MAX_COST_PER_OP; fee >= max(MIN_FEE, maxCost * FEE_PER_ETH / 1e18);
///    at most MAX_TOKENS tokens per stealth exit; the S-mode sender must hold >= fee at validation.
///  - Replay protection: the EntryPoint nonce plus the v0.8 EIP-712 userOpHash (chainId, EntryPoint).
///    In signer mode the sponsor signature also covers sender, nonce, callData, gas fields, fee,
///    chainId, this address and a validity window (returned as validUntil/validAfter).
///  - Deposit accounting: postOp books gas sponsored, fees collected and bad debt; owner withdraws fees.
///  - Griefing: S mode is paid even if the sweep fails, as long as exit() itself runs: validation
///    requires callGasLimit >= MIN_STEALTH_CALL_GAS so the approval cannot be starved of gas. K mode
///    cannot be (the sweep is what brings the fee). A sender whose op reverts or fails to pay gets a
///    strike and is refused after MAX_STRIKES.
///    Strikes stop repeat offenders, not Sybils (fresh senders are free): run with SIGNER set
///    (off-chain simulation before signing) for public use.
/// @dev Validation reads only calldata, immutables, the sender's code, FEE_TOKEN.balanceOf(sender) and
///  strikes[sender] (both sender-associated). It returns a context (postOp), so ERC-7562 bundlers require
///  this paymaster to be staked. Replayed against the eth-infinitism bundler + geth erc7562Tracer
///  (ts/e2e/erc7562/).
contract SweepPaymaster is BasePaymaster {
    struct Execution {
        address target;
        uint256 value;
        bytes callData;
    }

    struct Config {
        address module;          // PrivateReceiveModule (K mode)
        bytes4 sweepSelector;    // module.batchSweep selector
        address accountImpl;     // StealthSweepAccount 7702 delegate (S mode)
        address feeToken;
        uint256 minFee;          // floor per op, fee-token units
        uint256 feePerEth;       // fee-token units charged per 1e18 wei of maxCost (price ceiling incl. margin)
        uint256 maxCostPerOp;    // wei
        uint256 maxTokens;       // tokens per S-mode exit
        uint256 maxStrikes;      // refuse sender after this many failed ops
        address signer;          // address(0) = permissionless mode
    }

    /// @dev One slot, written once per op (keeps postOp cheap).
    struct Totals {
        uint96 sponsoredWei;     // actualGasCost as passed to postOp (excludes postOp's own gas)
        uint96 feesCollected;    // fee-token units received
        uint32 ops;
        uint32 failed;           // reverted or unpaid ops
    }

    /// @dev Second slot, written only on bad debt or withdrawal.
    struct Ledger {
        uint128 badDebtWei;      // gas of ops that did not pay
        uint128 feesWithdrawn;
    }

    enum Mode {
        None,
        Kernel,
        Stealth
    }

    bytes4 private constant EXECUTE = bytes4(keccak256("execute(bytes32,bytes)"));
    uint256 private constant PM_DATA = 52;
    uint256 private constant FIXED_DATA = 64; // feeToken 20 + fee 32 + validUntil 6 + validAfter 6
    /// @notice S mode: minimum callGasLimit, enough for exit() to approve the reserve and survive a failed sweep.
    uint256 public constant MIN_STEALTH_CALL_GAS = 100_000;

    address public immutable MODULE;
    bytes4 public immutable SWEEP_SELECTOR;
    address public immutable ACCOUNT_IMPL;
    address public immutable FEE_TOKEN;
    uint256 public immutable MIN_FEE;
    uint256 public immutable FEE_PER_ETH;
    uint256 public immutable MAX_COST_PER_OP;
    uint256 public immutable MAX_TOKENS;
    uint256 public immutable MAX_STRIKES;
    address public immutable SIGNER;
    /// @notice Set by `revokeSigner` once SIGNER has non-7702 code, so validation never does EXTCODESIZE on a bare EOA (ERC-7562 OP-041).
    bool public signerRevoked;

    mapping(address sender => uint256) public strikes;
    Totals public totals;
    Ledger public ledger;

    event Sponsored(address indexed sender, Mode mode, uint256 actualGasCost, uint256 feeCharged, bool paid);

    error NotASweep();
    error WrongFeeToken();
    error FeeTooLow(uint256 fee, uint256 required);
    error CostTooHigh(uint256 maxCost);
    error TooManyStrikes();
    error InsufficientBalance();
    error BadPaymasterData();
    error ExceedsCollected();
    error CallGasTooLow();
    error NoSigner();
    error SignerStillEcdsa();
    error SignerAlreadyRevoked();
    /// @notice `fee` or `maxCostPerOp` exceeds the uint96 range used by `totals`.
    error ExceedsLedger(uint256 value);

    constructor(IEntryPoint ep, Config memory c) BasePaymaster(ep) {
        // Gas costs are recorded in a uint96 field.
        if (c.maxCostPerOp > type(uint96).max) revert ExceedsLedger(c.maxCostPerOp);
        MODULE = c.module;
        SWEEP_SELECTOR = c.sweepSelector;
        ACCOUNT_IMPL = c.accountImpl;
        FEE_TOKEN = c.feeToken;
        MIN_FEE = c.minFee;
        FEE_PER_ETH = c.feePerEth;
        MAX_COST_PER_OP = c.maxCostPerOp;
        MAX_TOKENS = c.maxTokens;
        MAX_STRIKES = c.maxStrikes;
        SIGNER = c.signer;
    }

    // ------------------------------------------------------------------ quote / hash

    function requiredFee(uint256 maxCost) public view returns (uint256 f) {
        f = (maxCost * FEE_PER_ETH + 1e18 - 1) / 1e18;
        if (f < MIN_FEE) f = MIN_FEE;
    }

    /// @notice What SIGNER signs (eth_sign / EIP-191 personal message over this hash).
    function getHash(PackedUserOperation calldata op, address feeToken, uint256 fee, uint48 validUntil, uint48 validAfter)
        public
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encode(
                op.sender,
                op.nonce,
                keccak256(op.initCode),
                keccak256(op.callData),
                op.accountGasLimits,
                bytes32(op.paymasterAndData[20:PM_DATA]), // pm gas limits
                op.preVerificationGas,
                op.gasFees,
                block.chainid,
                address(this),
                feeToken,
                fee,
                validUntil,
                validAfter
            )
        );
    }

    // ------------------------------------------------------------------ validation

    function _validatePaymasterUserOp(PackedUserOperation calldata op, bytes32, uint256 maxCost)
        internal
        view
        override
        returns (bytes memory context, uint256 validationData)
    {
        bytes calldata d = op.paymasterAndData;
        uint256 need = PM_DATA + FIXED_DATA + (SIGNER == address(0) ? 0 : 65);
        if (d.length != need) revert BadPaymasterData();
        address feeToken = address(bytes20(d[PM_DATA:PM_DATA + 20]));
        uint256 fee = uint256(bytes32(d[PM_DATA + 20:PM_DATA + 52]));
        uint48 validUntil = uint48(bytes6(d[PM_DATA + 52:PM_DATA + 58]));
        uint48 validAfter = uint48(bytes6(d[PM_DATA + 58:PM_DATA + 64]));

        if (feeToken != FEE_TOKEN) revert WrongFeeToken();
        if (maxCost > MAX_COST_PER_OP) revert CostTooHigh(maxCost);
        uint256 req = requiredFee(maxCost);
        if (fee < req) revert FeeTooLow(fee, req);
        // Fees must fit in the uint96 feesCollected field.
        if (fee > type(uint96).max) revert ExceedsLedger(fee);
        if (strikes[op.sender] >= MAX_STRIKES) revert TooManyStrikes();

        Mode mode = sweepMode(op.sender, op.callData, fee);
        if (mode == Mode.None) revert NotASweep();
        if (mode == Mode.Stealth) {
            if (uint128(uint256(op.accountGasLimits)) < MIN_STEALTH_CALL_GAS) revert CallGasTooLow();
            if (IERC20PM(FEE_TOKEN).balanceOf(op.sender) < fee) revert InsufficientBalance();
        }

        bool sigFailed;
        if (SIGNER != address(0)) {
            bytes32 h = getHash(op, feeToken, fee, validUntil, validAfter);
            h = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", h));
            sigFailed = signerRevoked || _recover(h, d[PM_DATA + FIXED_DATA:]) != SIGNER;
        }
        return (abi.encode(op.sender, mode, fee), _packValidationData(sigFailed, validUntil, validAfter));
    }

    /// @notice Which sponsored shape this is (None = refuse). Pure decoding of calldata plus the sender's code.
    function sweepMode(address sender, bytes calldata callData, uint256 fee) public view returns (Mode) {
        if (callData.length < 4) return Mode.None;
        bytes4 sel = bytes4(callData[0:4]);
        if (sel == StealthSweepAccount.exit.selector) {
            if (ACCOUNT_IMPL == address(0) || !_delegatesTo(sender, ACCOUNT_IMPL)) return Mode.None;
            StealthSweepAccount.Exit memory e = abi.decode(callData[4:], (StealthSweepAccount.Exit));
            if (e.reserveToken != FEE_TOKEN || e.reserveFor != address(this) || e.reserveAmount < fee) return Mode.None;
            if (e.tokens.length > MAX_TOKENS) return Mode.None;
            return Mode.Stealth;
        }
        if (sel != EXECUTE || MODULE == address(0)) return Mode.None;
        (bytes32 m, bytes memory data) = abi.decode(callData[4:], (bytes32, bytes));
        if (bytes1(m) != 0x01 || m[1] != 0x00) return Mode.None; // batch, revert-on-fail
        Execution[] memory ex = abi.decode(data, (Execution[]));
        if (ex.length != 2) return Mode.None;
        if (ex[0].target != MODULE || ex[0].value != 0 || _sel(ex[0].callData) != SWEEP_SELECTOR) return Mode.None;
        if (_word(ex[0].callData, 0) != uint256(uint160(sender))) return Mode.None;
        if (ex[1].target != FEE_TOKEN || ex[1].value != 0 || _sel(ex[1].callData) != 0xa9059cbb) return Mode.None;
        if (_word(ex[1].callData, 0) != uint256(uint160(address(this)))) return Mode.None;
        if (_word(ex[1].callData, 1) != fee) return Mode.None; // in-band transfer must equal the quoted fee
        return Mode.Kernel;
    }

    /// @dev Backwards-compatible view used by the SDK and the old tests.
    function isSponsoredSweep(address sender, bytes calldata callData, uint256 fee) external view returns (bool) {
        return sweepMode(sender, callData, fee) != Mode.None;
    }

    // ------------------------------------------------------------------ postOp + accounting

    function _postOp(PostOpMode opMode, bytes calldata context, uint256 actualGasCost, uint256) internal override {
        (address sender, Mode mode, uint256 fee) = abi.decode(context, (address, Mode, uint256));
        bool paid;
        if (mode == Mode.Stealth) {
            // pull the reserved fee whatever happened in the sweep
            (bool ok, bytes memory r) =
                FEE_TOKEN.call(abi.encodeWithSelector(0x23b872dd, sender, address(this), fee));
            paid = ok && (r.length == 0 || abi.decode(r, (bool)));
        } else {
            paid = opMode == PostOpMode.opSucceeded; // the batch is revert-on-fail, so success == transfer done
        }
        Totals memory t = totals;
        t.sponsoredWei += uint96(actualGasCost);
        t.ops += 1;
        if (paid) t.feesCollected += uint96(fee);
        else ledger.badDebtWei += uint128(actualGasCost);
        if (!paid || opMode != PostOpMode.opSucceeded) {
            t.failed += 1;
            strikes[sender] += 1;
        }
        totals = t;
        emit Sponsored(sender, mode, actualGasCost, paid ? fee : 0, paid);
    }

    function withdrawFees(address to, uint256 amount) external onlyOwner {
        Ledger storage l = ledger;
        if (l.feesWithdrawn + amount > totals.feesCollected) revert ExceedsCollected();
        l.feesWithdrawn += uint128(amount);
        (bool ok, bytes memory r) = FEE_TOKEN.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        require(ok && (r.length == 0 || abi.decode(r, (bool))), "transfer");
    }

    /// @notice Rescue a token other than the fee token (fee token goes through withdrawFees).
    function withdrawToken(address token, address to, uint256 amount) external onlyOwner {
        require(token != FEE_TOKEN, "use withdrawFees");
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        require(ok && (r.length == 0 || abi.decode(r, (bool))), "transfer");
    }

    function clearStrikes(address sender) external onlyOwner {
        strikes[sender] = 0;
    }

    // ------------------------------------------------------------------ helpers

    /// @notice Lock the ECDSA sponsor path once SIGNER has raw code that is not a 7702 designator (EIP-8151).
    ///         Callable by anyone. Not used during UserOp validation, so it cannot trip ERC-7562 OP-041.
    function revokeSigner() external {
        if (SIGNER == address(0)) revert NoSigner();
        if (signerRevoked) revert SignerAlreadyRevoked();
        if (_ecdsaCodeOk(SIGNER)) revert SignerStillEcdsa();
        signerRevoked = true;
    }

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

    /// @dev EIP-7702 delegation (0xef0100 || impl) or, after EIP-7851, an ECDSA-retired delegation
    /// (0xef0101 || impl) to the expected account implementation. Accepting 0xef0101 is safe for the
    /// paymaster: it only sponsors an op the account itself validated. On a chain where EIP-8151 is live, a
    /// 0xef0101 account's own-key signature no longer recovers, its validateUserOp fails, and the bundler drops
    /// the op in simulation before the paymaster is charged; on a chain with EIP-7851 alone the account still
    /// validates its ECDSA UserOps, and the sweep must not be refused as NotASweep.
    function _delegatesTo(address a, address impl) private view returns (bool) {
        bytes memory c = _codeOf(a);
        if (c.length != 23) return false;
        bytes32 w;
        assembly { w := mload(add(c, 32)) }
        bytes3 prefix = bytes3(w);
        return (prefix == 0xef0100 || prefix == 0xef0101) && address(bytes20(w << 24)) == impl;
    }

    /// @dev Raw account code (a delegation indicator as stored, not followed). A test harness overrides it,
    /// because revm refuses to hold 0xef0101 code (vm.etch: "Unsupported Eip7702 version").
    function _codeOf(address a) internal view virtual returns (bytes memory) {
        return a.code;
    }

    /// @dev ecrecover assumption (reviewed 2026-12-10 for EIP-8151 / EIP-7851): SIGNER must stay a plain
    /// ECDSA key. If SIGNER is (or becomes) a 0xef0101 account that retired its ECDSA key, ecrecover returns
    /// empty output for it, this returns address(0) != SIGNER and every signed op gets sigFailed. That fails
    /// closed: the paymaster stops sponsoring, no user funds are touched; the fix is a new paymaster with a
    /// fresh SIGNER. `_delegatesTo` accepts both 0xef0100 and 0xef0101 (EIP-7851) senders (fixed 2026-12-11:
    /// before, a 7851-migrated account was refused as NotASweep); whether a 0xef0101 account can still validate
    /// its own UserOps is decided by the account and EIP-8151, not here. Accounts whose ECDSA key no longer
    /// vouches exit via StealthSweepAccount.recoveryExit, without this paymaster.
    function _recover(bytes32 h, bytes calldata sig) private pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (v < 27) v += 27;
        if (uint256(s) > 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0) return address(0);
        return ecrecover(h, v, r, s);
    }

    function _sel(bytes memory b) private pure returns (bytes4 s) {
        if (b.length < 4) return 0;
        assembly { s := mload(add(b, 32)) }
    }

    /// @dev i-th 32-byte argument word after the selector.
    function _word(bytes memory b, uint256 i) private pure returns (uint256 w) {
        if (b.length < 4 + 32 * (i + 1)) return type(uint256).max;
        assembly { w := mload(add(add(b, 36), mul(i, 32))) }
    }
}
