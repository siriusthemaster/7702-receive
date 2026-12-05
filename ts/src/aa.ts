// ERC-4337 v0.8 helpers for the Kernel path: build a sweep UserOperation and bundle it locally.
// The local bundler sends handleOps as a type-4 tx so the one-time 7702 authorizations ride along.
// Public bundlers do not do this; with them, only permit items (or already delegated addresses) work.
import {
  concat,
  encodeAbiParameters,
  encodeFunctionData,
  pad,
  parseAbi,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { moduleAbi, type SweepItem } from "./receive.js";

export const entryPointAbi = parseAbi([
  "struct PackedUserOperation { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }",
  "function handleOps(PackedUserOperation[] ops, address beneficiary)",
  "function getUserOpHash(PackedUserOperation op) view returns (bytes32)",
  "function getNonce(address sender, uint192 key) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);

export type PackedUserOperation = {
  sender: Address;
  nonce: bigint;
  initCode: Hex;
  callData: Hex;
  accountGasLimits: Hex;
  preVerificationGas: bigint;
  gasFees: Hex;
  paymasterAndData: Hex;
  signature: Hex;
};

const PERMIT = "(address stealth,address token,uint256 value,uint256 deadline,uint8 v,bytes32 r,bytes32 s)";
export type PermitItem = { stealth: Address; token: Address; value: bigint; deadline: bigint; v: number; r: Hex; s: Hex };
void PERMIT;

const two128 = (hi: bigint, lo: bigint) => pad(toHex((hi << 128n) | lo), { size: 32 });

/** ERC-7579 batch execute: [module.batchSweep(account, items, permits, fee 0), feeToken.transfer(paymaster, pmFee)]. */
export function sweepCallData(p: {
  account: Address;
  module: Address;
  items: SweepItem[];
  permits?: PermitItem[];
  paymaster: Address;
  feeToken: Address;
  paymasterFee: bigint;
}): Hex {
  const sweep = encodeFunctionData({
    abi: moduleAbi,
    functionName: "batchSweep",
    args: [p.account, p.items, (p.permits ?? []) as never, { token: "0x0000000000000000000000000000000000000000", amount: 0n }],
  });
  const reimburse = encodeFunctionData({
    abi: parseAbi(["function transfer(address,uint256) returns (bool)"]),
    functionName: "transfer",
    args: [p.paymaster, p.paymasterFee],
  });
  const execs = encodeAbiParameters(
    [{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "callData", type: "bytes" }] }],
    [[
      { target: p.module, value: 0n, callData: sweep },
      { target: p.feeToken, value: 0n, callData: reimburse },
    ]],
  );
  const mode = pad("0x01", { dir: "right", size: 32 }); // callType batch, execType default
  return encodeFunctionData({ abi: parseAbi(["function execute(bytes32,bytes)"]), functionName: "execute", args: [mode, execs] });
}

/** Build and sign a v0.8 UserOperation for a Kernel ECDSA account (root signer signs the raw userOpHash). */
export async function buildUserOp(p: {
  client: PublicClient;
  entryPoint: Address;
  sender: Address;
  ownerKey: Hex;
  callData: Hex;
  initCode?: Hex;
  paymaster: Address;
  /** SweepPaymaster data after the static fields: feeToken | fee | validUntil | validAfter [| signature] */
  paymasterData?: Hex;
  gas?: { verification: bigint; call: bigint; preVerification: bigint; pmVerification: bigint; pmPostOp: bigint };
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}): Promise<PackedUserOperation> {
  const g = p.gas ?? { verification: 1_500_000n, call: 1_500_000n, preVerification: 60_000n, pmVerification: 200_000n, pmPostOp: 80_000n };
  const nonce = (await p.client.readContract({ address: p.entryPoint, abi: entryPointAbi, functionName: "getNonce", args: [p.sender, 0n] })) as bigint;
  const op: PackedUserOperation = {
    sender: p.sender,
    nonce,
    initCode: p.initCode ?? "0x",
    callData: p.callData,
    accountGasLimits: two128(g.verification, g.call),
    preVerificationGas: g.preVerification,
    gasFees: two128(p.maxPriorityFeePerGas, p.maxFeePerGas),
    paymasterAndData: concat([p.paymaster, pad(toHex(g.pmVerification), { size: 16 }), pad(toHex(g.pmPostOp), { size: 16 }), p.paymasterData ?? "0x"]),
    signature: "0x",
  };
  const hash = (await p.client.readContract({ address: p.entryPoint, abi: entryPointAbi, functionName: "getUserOpHash", args: [op] })) as Hex;
  op.signature = await privateKeyToAccount(p.ownerKey).sign({ hash });
  return op;
}

export function handleOpsData(ops: PackedUserOperation[], beneficiary: Address): Hex {
  return encodeFunctionData({ abi: entryPointAbi, functionName: "handleOps", args: [ops, beneficiary] });
}
