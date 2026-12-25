/**
 * D-107: proof harness core for the Gasless Atomic Stealth Sweep (Option A): one EIP-7702 type-4 transaction from a
 * sponsor that carries the one-time stealth key's authorization and a call to PinnedSweepEntry7702.sweep.
 * Author: Sirius (@siriusthemaster).
 *
 * This module never signs and never broadcasts. It provides:
 * - readOnlyTransport: a viem transport that refuses every JSON-RPC method outside a read allowlist, so a mainnet
 *   client built on it cannot send a transaction even by mistake;
 * - mainnetPreflight: read-only checks against a chain (chain id, token code, pinned EXTCODEHASH of the delegate,
 *   the entry's pinned hash, stealth and sponsor state, fee estimate);
 * - buildSweepProof: reads a mined sweep transaction and its receipt by hash and returns a proof object with every
 *   check that the published tx hash is the sweep it claims to be;
 * - canonicalJson / proofDigest: deterministic serialisation (sorted keys, bigints as decimal strings) and its
 *   keccak256, so the same chain state always yields byte-identical artifacts.
 */
import {
  custom,
  decodeEventLog,
  getAddress,
  http,
  keccak256,
  parseAbi,
  parseAbiItem,
  toHex,
  type Address,
  type EIP1193RequestFn,
  type Hex,
  type PublicClient,
  type Transport,
} from "viem";
import { recoverAuthorizationAddress } from "viem/utils";
import { PINNED_RUNTIME_CODEHASHES } from "./delegateGuard.js";

export const AUTHOR = "Sirius (@siriusthemaster)";
export const PROOF_SCHEMA = "eph.sweep-proof/v1";
export const PREFLIGHT_SCHEMA = "eph.sweep-preflight/v1";
export const MAINNET_CHAIN_ID = 1;
export const MAINNET_USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
export const PINNED_DELEGATE_CODEHASH = PINNED_RUNTIME_CODEHASHES.StealthSweep7702 as Hex;
/** Gas budget used for the sponsor cost estimate (D-106 fork measurement of the first sweep was 161098). */
export const SWEEP_GAS_BUDGET = 200_000n;

/** JSON-RPC methods a read-only client may call. Everything else (send, sign, anvil_*, evm_*) is refused. */
export const READ_ONLY_METHODS: ReadonlySet<string> = new Set([
  "eth_chainId",
  "net_version",
  "web3_clientVersion",
  "eth_blockNumber",
  "eth_getBlockByNumber",
  "eth_getBlockByHash",
  "eth_getCode",
  "eth_getBalance",
  "eth_getTransactionCount",
  "eth_getStorageAt",
  "eth_call",
  "eth_estimateGas",
  "eth_gasPrice",
  "eth_maxPriorityFeePerGas",
  "eth_feeHistory",
  "eth_getLogs",
  "eth_getTransactionByHash",
  "eth_getTransactionReceipt",
]);

export class ReadOnlyViolation extends Error {
  constructor(public readonly method: string) {
    super(`read-only transport refused ${method}: this harness never sends, signs or mutates state on this RPC`);
    this.name = "ReadOnlyViolation";
  }
}

/** Wrap an EIP-1193 request function so only READ_ONLY_METHODS reach it. */
export function readOnlyRequest(inner: EIP1193RequestFn): EIP1193RequestFn {
  return (async (args: { method: string; params?: unknown }) => {
    if (!READ_ONLY_METHODS.has(args.method)) throw new ReadOnlyViolation(args.method);
    return inner(args as never);
  }) as EIP1193RequestFn;
}

/** viem transport over HTTP that refuses non-read methods before any byte leaves the process. */
export function readOnlyTransport(url: string): Transport {
  const inner = http(url, { retryCount: 2 })({});
  return custom({ request: readOnlyRequest(inner.request) });
}

// ------------------------------------------------------------------ canonical JSON

/** Deterministic JSON: object keys sorted, bigints as decimal strings, undefined dropped, 2-space indent. */
export function canonicalJson(v: unknown): string {
  const norm = (x: unknown): unknown => {
    if (typeof x === "bigint") return x.toString();
    if (Array.isArray(x)) return x.map(norm);
    if (x && typeof x === "object") {
      const o: Record<string, unknown> = {};
      for (const k of Object.keys(x).sort()) {
        const val = (x as Record<string, unknown>)[k];
        if (val !== undefined) o[k] = norm(val);
      }
      return o;
    }
    return x;
  };
  return JSON.stringify(norm(v), null, 2) + "\n";
}

/** keccak256 over the canonical JSON of `v` without its `digest` field. */
export function proofDigest(v: Record<string, unknown>): Hex {
  const { digest: _d, ...rest } = v;
  return keccak256(toHex(canonicalJson(rest)));
}

export function withDigest<T extends Record<string, unknown>>(v: T): T & { digest: Hex } {
  return { ...v, digest: proofDigest(v) };
}

// ------------------------------------------------------------------ shared ABIs and helpers

export const entryAbi = parseAbi([
  "function DELEGATE_CODEHASH() view returns (bytes32)",
  "function delegateOf(address) view returns (address)",
  "event SponsoredSweep(address indexed stealth, address indexed delegate, address indexed sponsor, uint256 fee)",
]);
const erc20Abi = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const sponsoredSweepEvent = entryAbi.find((x) => x.type === "event" && x.name === "SponsoredSweep")!;

/** EIP-7702 designator target of `code`, or null if `code` is not exactly 0xef0100 || address. */
export function designatorTarget(code: Hex | undefined): Address | null {
  if (!code || code.length !== 2 + 46 || !code.toLowerCase().startsWith("0xef0100")) return null;
  return getAddress(`0x${code.slice(8)}`);
}

export type Check = { name: string; ok: boolean; detail: string };
const check = (name: string, ok: boolean, detail: string): Check => ({ name, ok, detail });

type Reader = Pick<PublicClient, "getChainId" | "getBlock" | "getCode" | "getBalance" | "getTransactionCount" | "readContract" | "estimateFeesPerGas">;

// ------------------------------------------------------------------ preflight (read only)

export type PreflightInput = {
  /** Expected chain id; 1 for mainnet. */
  chainId: number;
  token: Address;
  delegate?: Address;
  entry?: Address;
  stealth?: Address;
  sponsor?: Address;
  pin?: Hex;
};

export type Preflight = {
  schema: typeof PREFLIGHT_SCHEMA;
  author: string;
  label: string;
  chainId: number;
  block: { number: bigint; hash: Hex; timestamp: bigint; baseFeePerGas: bigint | null };
  pin: Hex;
  inputs: Record<string, string | null>;
  fee: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; sweepGasBudget: bigint; sponsorCostCeilingWei: bigint };
  state: Record<string, unknown>;
  checks: Check[];
  pending: string[];
  ready: boolean;
};

/**
 * Read-only readiness checks at one block. `ready` is true only when every check passes and nothing is pending
 * (delegate, entry, stealth and sponsor all given). Missing inputs are reported as pending, not as failures.
 */
export async function mainnetPreflight(c: Reader, inp: PreflightInput, label: string): Promise<Preflight> {
  const pin = inp.pin ?? PINNED_DELEGATE_CODEHASH;
  const checks: Check[] = [];
  const pending: string[] = [];
  const state: Record<string, unknown> = {};
  const chainId = await c.getChainId();
  checks.push(check("chain_id", chainId === inp.chainId, `rpc chain id ${chainId}, expected ${inp.chainId}`));
  const b = await c.getBlock({ blockTag: "latest" });
  const blockNumber = b.number!;
  const at = { blockNumber };
  const fees = await c.estimateFeesPerGas();
  const ceiling = SWEEP_GAS_BUDGET * fees.maxFeePerGas;

  const tokenCode = await c.getCode({ address: inp.token, ...at });
  checks.push(check("token_has_code", !!tokenCode && tokenCode !== "0x", `${inp.token} code bytes ${tokenCode ? (tokenCode.length - 2) / 2 : 0}`));

  if (inp.delegate) {
    const code = await c.getCode({ address: inp.delegate, ...at });
    const h = code && code !== "0x" ? keccak256(code) : null;
    state.delegateCodehash = h;
    checks.push(check("delegate_extcodehash_pinned", h === pin, `EXTCODEHASH(${inp.delegate}) = ${h ?? "no code"}, pin ${pin}`));
  } else pending.push("delegate: StealthSweep7702 address not given (set DELEGATE)");

  if (inp.entry) {
    const code = await c.getCode({ address: inp.entry, ...at });
    if (!code || code === "0x") checks.push(check("entry_pin_matches", false, `${inp.entry} has no code`));
    else {
      const p = await c.readContract({ address: inp.entry, abi: entryAbi, functionName: "DELEGATE_CODEHASH", ...at });
      state.entryDelegateCodehash = p;
      checks.push(check("entry_pin_matches", p === pin, `PinnedSweepEntry7702.DELEGATE_CODEHASH() = ${p}, pin ${pin}`));
    }
  } else pending.push("entry: PinnedSweepEntry7702 address not given (set ENTRY)");

  if (inp.stealth) {
    const code = await c.getCode({ address: inp.stealth, ...at });
    const eth = await c.getBalance({ address: inp.stealth, ...at });
    const tok = await c.readContract({ address: inp.token, abi: erc20Abi, functionName: "balanceOf", args: [inp.stealth], ...at });
    const nonce = await c.getTransactionCount({ address: inp.stealth, ...at });
    const target = designatorTarget(code);
    state.stealth = { eth, token: tok, nonce, code: code ?? "0x", designator: target, authorizationNonceToSign: nonce };
    const codeOk = !code || code === "0x" || (target !== null && (!inp.delegate || target === getAddress(inp.delegate)));
    checks.push(check("stealth_code_clean", codeOk, code && code !== "0x" ? `code ${code}` : "no code (fresh EOA)"));
    checks.push(check("stealth_holds_token", tok > 0n, `token balance ${tok}`));
    checks.push(check("stealth_holds_no_eth", eth === 0n, `ETH balance ${eth} wei (gasless claim needs 0)`));
  } else pending.push("stealth: one-time address not given (set STEALTH)");

  if (inp.sponsor) {
    const eth = await c.getBalance({ address: inp.sponsor, ...at });
    state.sponsor = { eth, nonce: await c.getTransactionCount({ address: inp.sponsor, ...at }) };
    checks.push(check("sponsor_can_pay_gas", eth >= ceiling, `sponsor ETH ${eth} wei, ceiling ${ceiling} wei (${SWEEP_GAS_BUDGET} gas at maxFeePerGas)`));
  } else pending.push("sponsor: sponsor address not given (set SPONSOR)");

  return {
    schema: PREFLIGHT_SCHEMA,
    author: AUTHOR,
    label,
    chainId,
    block: { number: blockNumber, hash: b.hash!, timestamp: b.timestamp, baseFeePerGas: b.baseFeePerGas ?? null },
    pin,
    inputs: { token: inp.token, delegate: inp.delegate ?? null, entry: inp.entry ?? null, stealth: inp.stealth ?? null, sponsor: inp.sponsor ?? null },
    fee: { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas, sweepGasBudget: SWEEP_GAS_BUDGET, sponsorCostCeilingWei: ceiling },
    state,
    checks,
    pending,
    ready: pending.length === 0 && checks.every((x) => x.ok),
  };
}

// ------------------------------------------------------------------ proof from a mined tx (read only)

type ProofReader = Reader & Pick<PublicClient, "getTransaction" | "getTransactionReceipt">;

export type SweepProof = {
  schema: typeof PROOF_SCHEMA;
  author: string;
  label: string;
  chainId: number;
  txHash: Hex;
  block: { number: bigint; hash: Hex; timestamp: bigint };
  tx: { type: string; from: Address; to: Address | null; nonce: number; authorizations: { authority: Address | null; address: Address; chainId: number; nonce: number }[] };
  receipt: { status: string; gasUsed: bigint; effectiveGasPrice: bigint; sponsorGasCostWei: bigint; logCount: number };
  sweep: { stealth: Address | null; delegate: Address | null; sponsor: Address | null; fee: bigint | null };
  transfers: { token: Address; from: Address; to: Address; value: bigint }[];
  stealthState: { ethBefore: bigint; ethAfter: bigint; codeAfter: Hex; tokenAfter: Record<string, bigint> };
  pinned: { pin: Hex; delegateCodehashAtBlock: Hex | null; entryDelegateCodehash: Hex | null };
  checks: Check[];
  ok: boolean;
};

/**
 * Build the proof for a mined sweep by hash. Every value comes from the RPC at the receipt's block (and its parent
 * for the "before" reads). Checks: type-4, success, `to` is the entry, SponsoredSweep emitted with sponsor = tx.from,
 * an authorization by the stealth key to the delegate (or a designator already in place), designator after the tx,
 * EXTCODEHASH of the delegate equals the pin, the entry carries the same pin, stealth ETH stays 0, stealth token
 * balances end at 0, the fee goes to the sponsor.
 */
export async function buildSweepProof(c: ProofReader, p: { txHash: Hex; entry: Address; expectedChainId: number; label: string; pin?: Hex }): Promise<SweepProof> {
  const pin = p.pin ?? PINNED_DELEGATE_CODEHASH;
  const entry = getAddress(p.entry);
  const chainId = await c.getChainId();
  const tx = await c.getTransaction({ hash: p.txHash });
  const r = await c.getTransactionReceipt({ hash: p.txHash });
  const blk = await c.getBlock({ blockNumber: r.blockNumber });
  const at = { blockNumber: r.blockNumber };
  const before = { blockNumber: r.blockNumber - 1n };

  const authorizations = await Promise.all(
    (tx.authorizationList ?? []).map(async (a) => {
      let authority: Address | null = null;
      try {
        authority = getAddress(await recoverAuthorizationAddress({ authorization: a }));
      } catch {
        authority = null;
      }
      return { authority, address: getAddress(a.address), chainId: a.chainId, nonce: a.nonce };
    }),
  );

  let sweep: SweepProof["sweep"] = { stealth: null, delegate: null, sponsor: null, fee: null };
  const transfers: SweepProof["transfers"] = [];
  for (const l of r.logs) {
    if (getAddress(l.address) === entry) {
      try {
        const d = decodeEventLog({ abi: [sponsoredSweepEvent], data: l.data, topics: l.topics });
        sweep = { stealth: getAddress(d.args.stealth), delegate: getAddress(d.args.delegate), sponsor: getAddress(d.args.sponsor), fee: d.args.fee };
      } catch {
        /* not the sweep event */
      }
    }
    try {
      const d = decodeEventLog({ abi: [transferEvent], data: l.data, topics: l.topics });
      transfers.push({ token: getAddress(l.address), from: getAddress(d.args.from), to: getAddress(d.args.to), value: d.args.value });
    } catch {
      /* not an ERC-20 Transfer */
    }
  }

  const checks: Check[] = [];
  checks.push(check("chain_id", chainId === p.expectedChainId, `rpc chain id ${chainId}, expected ${p.expectedChainId}`));
  checks.push(check("tx_type_eip7702", tx.type === "eip7702", `tx type ${tx.type}`));
  checks.push(check("receipt_success", r.status === "success", `status ${r.status}`));
  checks.push(check("to_is_entry", !!tx.to && getAddress(tx.to) === entry, `to ${tx.to}, entry ${entry}`));
  checks.push(check("sponsored_sweep_event", sweep.stealth !== null, sweep.stealth ? `stealth ${sweep.stealth}` : "no SponsoredSweep log from the entry"));
  checks.push(check("sponsor_is_sender", sweep.sponsor !== null && sweep.sponsor === getAddress(tx.from), `event sponsor ${sweep.sponsor}, tx.from ${tx.from}`));

  const stealthEthBefore = sweep.stealth ? await c.getBalance({ address: sweep.stealth, ...before }) : 0n;
  const stealthEthAfter = sweep.stealth ? await c.getBalance({ address: sweep.stealth, ...at }) : 0n;
  const codeAfter = (sweep.stealth ? await c.getCode({ address: sweep.stealth, ...at }) : undefined) ?? "0x";
  const codeBefore = (sweep.stealth ? await c.getCode({ address: sweep.stealth, ...before }) : undefined) ?? "0x";
  const authByStealth = authorizations.find((a) => a.authority !== null && a.authority === sweep.stealth);
  const delegatedBefore = sweep.delegate !== null && designatorTarget(codeBefore) === sweep.delegate;
  checks.push(
    check(
      "stealth_authorized_delegate",
      (!!authByStealth && authByStealth.address === sweep.delegate && authByStealth.chainId === chainId) || delegatedBefore,
      authByStealth ? `authorization by ${authByStealth.authority} to ${authByStealth.address}, chain ${authByStealth.chainId}, nonce ${authByStealth.nonce}` : delegatedBefore ? "designator already in place before the tx" : "no matching authorization",
    ),
  );
  checks.push(check("stealth_designator_after", sweep.delegate !== null && designatorTarget(codeAfter) === sweep.delegate, `stealth code after ${codeAfter}`));

  const delegateCode = sweep.delegate ? await c.getCode({ address: sweep.delegate, ...at }) : undefined;
  const delegateCodehashAtBlock = delegateCode && delegateCode !== "0x" ? keccak256(delegateCode) : null;
  checks.push(check("delegate_extcodehash_pinned", delegateCodehashAtBlock === pin, `EXTCODEHASH(delegate) = ${delegateCodehashAtBlock}, pin ${pin}`));
  let entryDelegateCodehash: Hex | null = null;
  try {
    entryDelegateCodehash = await c.readContract({ address: entry, abi: entryAbi, functionName: "DELEGATE_CODEHASH", ...at });
  } catch {
    entryDelegateCodehash = null;
  }
  checks.push(check("entry_pin_matches", entryDelegateCodehash === pin, `entry DELEGATE_CODEHASH() = ${entryDelegateCodehash}`));
  checks.push(check("stealth_eth_zero", stealthEthBefore === 0n && stealthEthAfter === 0n, `stealth ETH before ${stealthEthBefore}, after ${stealthEthAfter}`));

  const tokens = [...new Set(transfers.filter((t) => t.from === sweep.stealth).map((t) => t.token))].sort();
  const tokenAfter: Record<string, bigint> = {};
  for (const t of tokens) tokenAfter[t] = await c.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [sweep.stealth!], ...at });
  checks.push(check("stealth_swept", tokens.length > 0 && Object.values(tokenAfter).every((v) => v === 0n), `swept tokens ${tokens.join(",") || "none"}`));
  const feePaid = sweep.fee === 0n || transfers.some((t) => t.from === sweep.stealth && t.to === sweep.sponsor && t.value === sweep.fee);
  checks.push(check("fee_to_sponsor", sweep.fee !== null && feePaid, `fee ${sweep.fee}`));

  return {
    schema: PROOF_SCHEMA,
    author: AUTHOR,
    label: p.label,
    chainId,
    txHash: p.txHash,
    block: { number: r.blockNumber, hash: r.blockHash, timestamp: blk.timestamp },
    tx: { type: tx.type, from: getAddress(tx.from), to: tx.to ? getAddress(tx.to) : null, nonce: tx.nonce, authorizations },
    receipt: { status: r.status, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, sponsorGasCostWei: r.gasUsed * r.effectiveGasPrice, logCount: r.logs.length },
    sweep,
    transfers,
    stealthState: { ethBefore: stealthEthBefore, ethAfter: stealthEthAfter, codeAfter, tokenAfter },
    pinned: { pin, delegateCodehashAtBlock, entryDelegateCodehash },
    checks,
    ok: checks.every((x) => x.ok),
  };
}
