// Private receive without gas funding: a one-time stealth EOA becomes an ERC-4337 v0.8 account for one
// UserOperation through EIP-7702 (delegate = StealthSweepAccount) and exits its funds to a destination it
// signed (a fresh address, the user's account, or a Privacy Pools sink clone). Gas comes from SweepPaymaster
// (repaid in the fee token out of the swept funds) or, for ETH receipts, from the stealth address's own ETH.
// Nobody ever sends ETH to the stealth address, so nothing links it to a gas funder.
//
// Key derivation covers ERC-5564 scheme 1 (secp256k1) and ERC-8441 scheme 3 (ML-KEM-768 + secp256k1)
// through erc8441-ts. Spending is always secp256k1 (the one-time key signs the 7702 authorization and the op).
import {
  concat,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  pad,
  parseAbi,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
  type SignedAuthorization,
} from "viem";
import { privateKeyToAccount, signAuthorization } from "viem/accounts";
import { checkAnnouncement, deriveStealthAddress, stealthPrivateKey, type StealthKeys } from "./stealth.js";
import { entryPointAbi, type PackedUserOperation } from "./aa.js";
import * as s3 from "../../../../t876/erc8441-ts/src/index.ts";

export const ENTRYPOINT_V08 = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108" as Address;
export const ZERO = "0x0000000000000000000000000000000000000000" as Address;
/** v0.8 initCode marker for an EIP-7702 sender (0x7702 padded to 20 bytes). */
export const INITCODE_7702 = pad("0x7702", { dir: "right", size: 20 });

export const EXIT_TUPLE =
  "(address to,address[] tokens,bool sweepEth,address sink,bytes sinkParams,address reserveToken,address reserveFor,uint256 reserveAmount)";
export const stealthAccountAbi = parseAbi([`function exit(${EXIT_TUPLE} e)`, "function ENTRY_POINT() view returns (address)"]);
export const paymasterAbi = parseAbi([
  "function requiredFee(uint256 maxCost) view returns (uint256)",
  "function strikes(address) view returns (uint256)",
  "function totals() view returns (uint96 sponsoredWei, uint96 feesCollected, uint32 ops, uint32 failed)",
  "function ledger() view returns (uint128 badDebtWei, uint128 feesWithdrawn)",
  "function SIGNER() view returns (address)",
  "function getDeposit() view returns (uint256)",
  "function deposit() payable",
  "struct PackedUserOperation { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }",
  "function getHash(PackedUserOperation op, address feeToken, uint256 fee, uint48 validUntil, uint48 validAfter) view returns (bytes32)",
]);
export const userOperationEvent = parseAbi([
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
])[0];

export type Exit = {
  to: Address;
  tokens: Address[];
  sweepEth: boolean;
  sink: Address;
  sinkParams: Hex;
  reserveToken: Address;
  reserveFor: Address;
  /** fee-token amount exit() approves to the paymaster before sweeping (>= the paymaster fee) */
  reserveAmount: bigint;
};

// ------------------------------------------------------------------ 1. one-time keys (scheme 1 and 3)

export type OneTime = { schemeId: 1 | 3; stealthAddress: Address; oneTimeKey: Hex; blockNumber?: bigint; metadata: Hex };
export type Scheme3Keys = ReturnType<typeof s3.deriveKeys>;

/** Recipient keys for ERC-8441 scheme 3 from a 32-byte master (HKDF, kohaku-stealth compatible). */
export function scheme3Keys(master: Uint8Array): Scheme3Keys {
  return s3.deriveKeys(master);
}

/** Sender side for either scheme: one-time address plus the announce args. */
export function payTo(meta: { schemeId: 1; metaAddress: Hex } | { schemeId: 3; metaAddress: Uint8Array }) {
  if (meta.schemeId === 1) {
    const p = deriveStealthAddress(meta.metaAddress);
    return { schemeId: 1n, stealthAddress: p.stealthAddress as Address, ephemeralPubKey: p.ephemeralPublicKey, viewTag: p.viewTag };
  }
  const p = s3.generateStealthAddress(meta.metaAddress);
  return { schemeId: 3n, stealthAddress: p.stealthAddress as Address, ephemeralPubKey: toHex(p.ephemeralPubKey), viewTag: p.viewTag };
}

export type AnnouncementLogLike = { topics: readonly Hex[]; data: Hex; blockNumber?: bigint | null };

/**
 * Scan Announcement logs and return the one-time keys that belong to us. Scheme 1 needs (pView, PSpend) to
 * detect and pSpend to spend; scheme 3 needs the 96-byte tracking key to detect and the master key to spend.
 */
export function oneTimeKeys(
  logs: AnnouncementLogLike[],
  keys: { scheme1?: StealthKeys; scheme3?: Scheme3Keys },
): OneTime[] {
  const out: OneTime[] = [];
  const scanner3 = keys.scheme3 ? s3.bindScanner(keys.scheme3.trackingKey, s3.decodeMetaAddress(keys.scheme3.metaAddress)) : null;
  for (const l of logs) {
    const a = s3.decodeAnnouncementLog({ topics: l.topics as string[], data: l.data });
    if (!a) continue;
    const metadata = toHex(a.metadata);
    if (a.schemeId === 1n && keys.scheme1) {
      const r = checkAnnouncement(keys.scheme1, { stealthAddress: a.stealthAddress, ephemeralPublicKey: toHex(a.ephemeralPubKey), viewTag: a.metadata[0] });
      if (r.match) {
        const k = stealthPrivateKey(keys.scheme1.pSpend, r.sharedHash!);
        out.push({ schemeId: 1, stealthAddress: a.stealthAddress as Address, oneTimeKey: k, blockNumber: l.blockNumber ?? undefined, metadata });
      }
    } else if (a.schemeId === 3n && scanner3 && keys.scheme3) {
      const m = s3.scanAnnouncement(scanner3, { schemeId: a.schemeId, stealthAddress: a.stealthAddress, ephemeralPubKey: a.ephemeralPubKey, metadata: a.metadata });
      if (m) {
        const k = toHex(s3.spendKey(keys.scheme3.masterKey, m));
        out.push({ schemeId: 3, stealthAddress: m.stealthAddress as Address, oneTimeKey: k, blockNumber: l.blockNumber ?? undefined, metadata });
      }
    }
  }
  for (const o of out) {
    if (privateKeyToAccount(o.oneTimeKey).address.toLowerCase() !== o.stealthAddress.toLowerCase()) throw new Error("one-time key does not control the address");
  }
  return out;
}

// ------------------------------------------------------------------ 2. 7702 authorization

/** The one-time key points its EOA at StealthSweepAccount. Nonce = the EOA's tx count (0 for a fresh address).
 *  Returns undefined if the address is already delegated to `accountImpl` (e.g. after a reverted handleOps
 *  that still applied the type-4 authorization). */
export async function signExitAuthorization(p: { client: PublicClient; oneTimeKey: Hex; chainId: number; accountImpl: Address }): Promise<SignedAuthorization | undefined> {
  const addr = privateKeyToAccount(p.oneTimeKey).address;
  const code = await p.client.getCode({ address: addr });
  if ((code ?? "0x").toLowerCase() === concat(["0xef0100", p.accountImpl]).toLowerCase()) return undefined;
  const nonce = await p.client.getTransactionCount({ address: addr, blockTag: "pending" });
  return signAuthorization({ privateKey: p.oneTimeKey, chainId: p.chainId, address: p.accountImpl, nonce });
}

// ------------------------------------------------------------------ 3. UserOperation

const two128 = (hi: bigint, lo: bigint) => pad(toHex((hi << 128n) | lo), { size: 32 });

export type Gas = { verification: bigint; call: bigint; preVerification: bigint; pmVerification: bigint; pmPostOp: bigint };
export const DEFAULT_GAS: Gas = { verification: 120_000n, call: 250_000n, preVerification: 60_000n, pmVerification: 60_000n, pmPostOp: 80_000n };
/** Sepolia storage writes are much more expensive than on anvil (a first approve exceeded 108k, OOG at the 120k default). */
export const SEPOLIA_GAS: Gas = { verification: 400_000n, call: 800_000n, preVerification: 80_000n, pmVerification: 200_000n, pmPostOp: 150_000n };

export function maxCost(g: Gas, maxFeePerGas: bigint, withPaymaster: boolean): bigint {
  return (g.verification + g.call + g.preVerification + (withPaymaster ? g.pmVerification + g.pmPostOp : 0n)) * maxFeePerGas;
}

export function exitCallData(e: Exit): Hex {
  return encodeFunctionData({ abi: stealthAccountAbi, functionName: "exit", args: [e] });
}

/** paymasterAndData for SweepPaymaster: pm | pmVerif(16) | pmPostOp(16) | feeToken | fee | validUntil(6) | validAfter(6) [| sig]. */
export function paymasterAndData(p: { paymaster: Address; gas: Gas; feeToken: Address; fee: bigint; validUntil?: number; validAfter?: number; signature?: Hex }): Hex {
  return concat([
    p.paymaster,
    pad(toHex(p.gas.pmVerification), { size: 16 }),
    pad(toHex(p.gas.pmPostOp), { size: 16 }),
    p.feeToken,
    pad(toHex(p.fee), { size: 32 }),
    pad(toHex(p.validUntil ?? 0), { size: 6 }),
    pad(toHex(p.validAfter ?? 0), { size: 6 }),
    ...(p.signature ? [p.signature] : []),
  ]);
}

/**
 * EntryPoint v0.8 userOpHash, computed locally. For a 7702 sender (initCode = 0x7702 marker) the initCode
 * hash is keccak(delegate), which getUserOpHash can only read after the delegation exists on chain.
 */
export function userOpHash08(op: PackedUserOperation, p: { entryPoint: Address; chainId: number; delegate?: Address }): Hex {
  const is7702 = op.initCode.toLowerCase().startsWith(INITCODE_7702.toLowerCase());
  if (is7702 && !p.delegate) throw new Error("7702 sender: pass the delegate address");
  const initCodeHash = is7702 ? keccak256(concat([p.delegate!, ("0x" + op.initCode.slice(42)) as Hex])) : keccak256(op.initCode);
  return _hashWithOverride(op, p.entryPoint, p.chainId, initCodeHash);
}

function _hashWithOverride(op: PackedUserOperation, ep: Address, chainId: number, initCodeHash: Hex): Hex {
  const TYPEHASH = keccak256(
    toHex("PackedUserOperation(address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData)"),
  );
  const structHash = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "address" }, { type: "uint256" }, { type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "bytes32" }, { type: "bytes32" }],
      [TYPEHASH, op.sender, op.nonce, initCodeHash, keccak256(op.callData), op.accountGasLimits as Hex, op.preVerificationGas, op.gasFees as Hex, keccak256(op.paymasterAndData)],
    ),
  );
  const DOMAIN = keccak256(toHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));
  const domainSep = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }],
      [DOMAIN, keccak256(toHex("ERC4337")), keccak256(toHex("1")), BigInt(chainId), ep],
    ),
  );
  return keccak256(concat(["0x1901", domainSep, structHash]));
}

export type ExitPlan = { op: PackedUserOperation; authorization?: SignedAuthorization; userOpHash: Hex; maxCost: bigint; fee: bigint };

/**
 * Build and sign the whole exit: 7702 authorization + UserOperation, both signed by the one-time key.
 * With `paymaster`, the fee is the paymaster's own quote (requiredFee(maxCost)) unless `fee` is given.
 * Without a paymaster, the stealth address pays the prefund from its own ETH (ETH receipts only).
 */
export async function buildExit(p: {
  client: PublicClient;
  chainId: number;
  entryPoint: Address;
  accountImpl: Address;
  oneTimeKey: Hex;
  to: Address;
  tokens: Address[];
  sweepEth: boolean;
  sink?: { address: Address; params: Hex };
  paymaster?: { address: Address; feeToken: Address; fee?: bigint; validUntil?: number; signer?: (h: Hex) => Promise<Hex> };
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  gas?: Gas;
}): Promise<ExitPlan> {
  const g = p.gas ?? DEFAULT_GAS;
  const sender = privateKeyToAccount(p.oneTimeKey).address;
  const authorization = await signExitAuthorization({ client: p.client, oneTimeKey: p.oneTimeKey, chainId: p.chainId, accountImpl: p.accountImpl });
  const pm = p.paymaster;
  const nonce = (await p.client.readContract({ address: p.entryPoint, abi: entryPointAbi, functionName: "getNonce", args: [sender, 0n] })) as bigint;
  const cost = maxCost(g, p.maxFeePerGas, !!pm);
  const fee = pm ? (pm.fee ?? ((await p.client.readContract({ address: pm.address, abi: paymasterAbi, functionName: "requiredFee", args: [cost] })) as bigint)) : 0n;
  const exit: Exit = {
    to: p.to,
    tokens: p.tokens,
    sweepEth: p.sweepEth,
    sink: p.sink?.address ?? ZERO,
    sinkParams: p.sink?.params ?? "0x",
    reserveToken: pm ? pm.feeToken : ZERO,
    reserveFor: pm ? pm.address : ZERO,
    reserveAmount: fee,
  };
  const op: PackedUserOperation = {
    sender,
    nonce,
    initCode: INITCODE_7702,
    callData: exitCallData(exit),
    accountGasLimits: two128(g.verification, g.call),
    preVerificationGas: g.preVerification,
    gasFees: two128(p.maxPriorityFeePerGas, p.maxFeePerGas),
    paymasterAndData: pm ? paymasterAndData({ paymaster: pm.address, gas: g, feeToken: pm.feeToken, fee, validUntil: pm.validUntil }) : "0x",
    signature: "0x",
  };
  if (pm?.signer) {
    // sponsor co-signature (signer mode): over getHash(op without its own signature)
    const h = (await p.client.readContract({ address: pm.address, abi: paymasterAbi, functionName: "getHash", args: [op as never, pm.feeToken, fee, pm.validUntil ?? 0, 0] })) as Hex;
    op.paymasterAndData = concat([op.paymasterAndData, await pm.signer(h)]);
  }
  const userOpHash = userOpHash08(op, { entryPoint: p.entryPoint, chainId: p.chainId, delegate: p.accountImpl });
  op.signature = await privateKeyToAccount(p.oneTimeKey).sign({ hash: userOpHash });
  return { op, authorization, userOpHash, maxCost: cost, fee };
}

// ------------------------------------------------------------------ 4. local bundler

/** handleOps calldata; the bundler sends it as a type-4 tx carrying every exit's 7702 authorization. */
export function bundle(plans: ExitPlan[], beneficiary: Address) {
  return {
    data: encodeFunctionData({ abi: entryPointAbi, functionName: "handleOps", args: [plans.map((x) => x.op), beneficiary] }),
    authorizationList: plans.map((x) => x.authorization).filter((a): a is SignedAuthorization => a !== undefined),
  };
}
