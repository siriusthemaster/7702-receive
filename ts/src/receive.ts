// TS helper for PrivateReceive7702 (EIP-7702 delegate) and PrivateReceiveModule (ERC-7579 executor).
import {
  encodeAbiParameters,
  encodeFunctionData,
  parseAbi,
  parseAbiItem,
  type Address,
  type Hex,
  type PublicClient,
  type SignedAuthorization,
} from "viem";
import { privateKeyToAccount, signAuthorization } from "viem/accounts";
import { checkAnnouncement, stealthPrivateKey, type StealthKeys } from "./stealth.js";
import { classifyAccountCode } from "./canary7851.js";

export const ANNOUNCER = "0x55649E01B5Df198D18D95b5cc5051630cfD45564" as Address;
export const REGISTRY = "0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538" as Address;
export const ETH_FEE = "0x0000000000000000000000000000000000000000" as Address;

export const announcementEvent = parseAbiItem(
  "event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)",
);

/** Shared EIP-712 Sweep, identical to StealthSweep7702 in @ephmoney/stealth-receive 0.3.0. */
export const SWEEP_TUPLE =
  "(address to,address[] tokens,bool sweepEth,address feeToken,uint256 fee,address feeRecipient,uint256 nonce,uint256 deadline)";
const ITEM = `(address stealth,${SWEEP_TUPLE} sweep,bytes sig)`;
const PERMIT = "(address stealth,address token,uint256 value,uint256 deadline,uint8 v,bytes32 r,bytes32 s)";
const FEE = "(address token,uint256 amount)";

export const delegateAbi = parseAbi([
  "function setup(bytes metaAddress, uint16 feeCapBps, address sponsor)",
  "function setPolicy(uint16 feeCapBps, address sponsor)",
  `function batchSweep(${ITEM}[] drains, ${PERMIT}[] permits, ${FEE} fee)`,
  "function policy() view returns ((uint16 feeCapBps, address sponsor))",
]);
export const moduleAbi = parseAbi([
  `function batchSweep(address account, ${ITEM}[] drains, ${PERMIT}[] permits, ${FEE} fee)`,
  "function isInitialized(address) view returns (bool)",
]);
export const sweepImplAbi = parseAbi(["function sweepNonce() view returns (uint256)"]);
export const batcherAbi = parseAbi([
  `function sweepMany(${ITEM}[] items)`,
  `function sweepToSink(${ITEM}[] items, address sink, bytes[] params, address[] settleTokens)`,
]);
export const sinkAbi = parseAbi([
  "function sinkAddress(bytes params) view returns (address)",
  "function deploy(bytes params) returns (address)",
  "function settle(bytes params, address[] tokens)",
]);
export const ppForwarderAbi = parseAbi([
  "function refund(address token)",
  "function ragequit(address pool, (uint256[2] pA, uint256[2][2] pB, uint256[2] pC, uint256[4] pubSignals) proof)",
]);

/** params for PrivacyPoolsSink: the Poseidon(nullifier, secret) precommitment of the note and a recovery address. */
export function ppParams(precommitment: bigint, recovery: Address): Hex {
  return encodeAbiParameters([{ type: "uint256" }, { type: "address" }], [precommitment, recovery]);
}
/** params for the generic ShieldedPoolSink: one pool commitment. */
export function commitmentParams(commitment: Hex): Hex {
  return encodeAbiParameters([{ type: "bytes32" }], [commitment]);
}

export type Found = { stealthAddress: Address; stealthKey: Hex; blockNumber: bigint; metadata: Hex };
export type Sweep = {
  to: Address;
  tokens: Address[];
  sweepEth: boolean;
  feeToken: Address; // 0x0 = ETH
  fee: bigint;
  feeRecipient: Address; // must be explicit when fee != 0 and a batch contract relays
  nonce: bigint;
  deadline: bigint;
};
export type SweepItem = { stealth: Address; sweep: Sweep; sig: Hex };
export type Fee = { token: Address; amount: bigint };

/** Scan ERC-5564 announcements for this receiver. The view key finds payments; the spend key derives the one-time keys. */
export async function scan(
  client: PublicClient,
  keys: Pick<StealthKeys, "pView" | "PSpend" | "pSpend">,
  opts: { announcer?: Address; fromBlock?: bigint; toBlock?: bigint } = {},
): Promise<Found[]> {
  const logs = await client.getLogs({
    address: opts.announcer ?? ANNOUNCER,
    event: announcementEvent,
    args: { schemeId: 1n },
    fromBlock: opts.fromBlock ?? 0n,
    toBlock: opts.toBlock ?? "latest",
  });
  const out: Found[] = [];
  for (const l of logs) {
    const { stealthAddress, ephemeralPubKey, metadata } = l.args as {
      stealthAddress: Address;
      ephemeralPubKey: Hex;
      metadata: Hex;
    };
    const viewTag = metadata && metadata.length >= 4 ? parseInt(metadata.slice(2, 4), 16) : undefined;
    const r = checkAnnouncement(keys, { stealthAddress, ephemeralPublicKey: ephemeralPubKey, viewTag });
    if (!r.match) continue;
    out.push({
      stealthAddress,
      stealthKey: stealthPrivateKey(keys.pSpend, r.sharedHash!),
      blockNumber: l.blockNumber!,
      metadata,
    });
  }
  return out;
}

export const SWEEP_TYPES = {
  Sweep: [
    { name: "to", type: "address" },
    { name: "tokens", type: "address[]" },
    { name: "sweepEth", type: "bool" },
    { name: "feeToken", type: "address" },
    { name: "fee", type: "uint256" },
    { name: "feeRecipient", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

/** Domain: name EphemeralStealthSweep, version 1, chainId, verifyingContract = the stealth address itself. */
export function sweepDomain(chainId: number, stealth: Address) {
  return { name: "EphemeralStealthSweep", version: "1", chainId, verifyingContract: stealth } as const;
}

/** EIP-712 Sweep signature by the one-time key. */
export async function signSweep(p: { stealthKey: Hex; chainId: number; sweep: Sweep }): Promise<SweepItem> {
  const acct = privateKeyToAccount(p.stealthKey);
  const sig = await acct.signTypedData({
    domain: sweepDomain(p.chainId, acct.address),
    types: SWEEP_TYPES,
    primaryType: "Sweep",
    message: p.sweep,
  });
  return { stealth: acct.address, sweep: p.sweep, sig };
}

/** Thrown when an account's ECDSA key is retired on this chain (EIP-7851 0xef0101): an ECDSA sweep would revert. */
export class EcdsaRetiredError extends Error {
  constructor(public readonly account: Address) {
    super("ECDSA is retired for " + account + " on this chain (0xef0101); use its non-ECDSA path");
    this.name = "EcdsaRetiredError";
  }
}

/** Refuses an account whose code is 0xef0101 || delegate. A check for 0xef0100 alone would miss it. */
export async function assertEcdsaLive(client: Pick<PublicClient, "getCode">, a: Address): Promise<void> {
  const code = await client.getCode({ address: a });
  if (classifyAccountCode(code).kind === "ef0101") throw new EcdsaRetiredError(a);
}

/** True if `a` already carries the 7702 designator 0xef0100 || impl. */
export async function isDelegatedTo(client: PublicClient, a: Address, impl: Address): Promise<boolean> {
  const code = await client.getCode({ address: a });
  return !!code && code.toLowerCase() === ("0xef0100" + impl.slice(2)).toLowerCase();
}

export type SweepPlan = {
  to: Address;
  data: Hex;
  authorizationList: SignedAuthorization[];
  items: SweepItem[];
};

export type Target =
  | { kind: "7702"; account: Address }
  | { kind: "module"; module: Address; account: Address }
  /** Pool sink: item i goes to sink.sinkAddress(params[i]) and is settled into the pool in the same tx. */
  | { kind: "sink"; batcher: Address; sink: Address; params: Hex[]; settleTokens: Address[] }
  /** Fresh addresses: item i goes to destinations[i]. Send separate plans at different times to avoid tx linkage. */
  | { kind: "fresh"; batcher: Address; destinations: Address[] };

const ZERO = "0x0000000000000000000000000000000000000000" as Address;

/**
 * Sign (and, for new one-time addresses, 7702-authorize) every item and encode one sponsor call.
 * All authorizations ride in the same type-4 tx, so N addresses cost one transaction.
 * `stealthFee` pays the sponsor from each one-time address (needed for sink and fresh targets, where
 * the account is not involved); `fee` is the account-level fee for 7702 and module targets.
 */
export async function signItems(p: {
  client: PublicClient;
  chainId: number;
  sweepImpl: Address;
  found: Pick<Found, "stealthKey">[];
  destinations: Address[];
  tokens: Address[];
  eth: boolean;
  stealthFee?: { token: Address; amountPerItem: bigint; recipient: Address };
  deadlineSec?: number;
}): Promise<{ items: SweepItem[]; authorizationList: SignedAuthorization[] }> {
  const block = await p.client.getBlock();
  const deadline = block.timestamp + BigInt(p.deadlineSec ?? 3600);
  const items: SweepItem[] = [];
  const authorizationList: SignedAuthorization[] = [];
  for (let i = 0; i < p.found.length; i++) {
    const key = p.found[i]!.stealthKey;
    const addr = privateKeyToAccount(key).address;
    let nonce = 0n;
    await assertEcdsaLive(p.client, addr); // 0xef0101: ECDSA retired here, an ECDSA sweep would revert
    if (await isDelegatedTo(p.client, addr, p.sweepImpl)) {
      nonce = (await p.client.readContract({ address: addr, abi: sweepImplAbi, functionName: "sweepNonce" })) as bigint;
    } else {
      const txNonce = await p.client.getTransactionCount({ address: addr });
      authorizationList.push(await signAuthorization({ privateKey: key, chainId: p.chainId, address: p.sweepImpl, nonce: txNonce }));
    }
    const sweep: Sweep = {
      to: p.destinations[i]!,
      tokens: p.tokens,
      sweepEth: p.eth,
      feeToken: p.stealthFee?.token ?? ZERO,
      fee: p.stealthFee?.amountPerItem ?? 0n,
      feeRecipient: p.stealthFee?.recipient ?? ZERO,
      nonce,
      deadline,
    };
    items.push(await signSweep({ stealthKey: key, chainId: p.chainId, sweep }));
  }
  return { items, authorizationList };
}

export async function buildBatchSweep(p: {
  client: PublicClient;
  chainId: number;
  sweepImpl: Address;
  target: Target;
  found: Pick<Found, "stealthKey">[];
  tokens: Address[];
  eth: boolean;
  fee?: Fee;
  stealthFee?: { token: Address; amountPerItem: bigint; recipient: Address };
  deadlineSec?: number;
}): Promise<SweepPlan> {
  const t = p.target;
  let destinations: Address[];
  if (t.kind === "7702" || t.kind === "module") destinations = p.found.map(() => t.account);
  else if (t.kind === "fresh") destinations = t.destinations;
  else {
    if (t.params.length !== p.found.length) throw new Error("one params blob per item");
    destinations = [];
    for (const prm of t.params)
      destinations.push((await p.client.readContract({ address: t.sink, abi: sinkAbi, functionName: "sinkAddress", args: [prm] })) as Address);
  }
  const { items, authorizationList } = await signItems({ ...p, destinations });
  const fee = p.fee ?? { token: ZERO, amount: 0n };
  let to: Address;
  let data: Hex;
  if (t.kind === "7702") {
    to = t.account;
    data = encodeFunctionData({ abi: delegateAbi, functionName: "batchSweep", args: [items, [], fee] });
  } else if (t.kind === "module") {
    to = t.module;
    data = encodeFunctionData({ abi: moduleAbi, functionName: "batchSweep", args: [t.account, items, [], fee] });
  } else if (t.kind === "sink") {
    to = t.batcher;
    data = encodeFunctionData({ abi: batcherAbi, functionName: "sweepToSink", args: [items, t.sink, t.params, t.settleTokens] });
  } else {
    to = t.batcher;
    data = encodeFunctionData({ abi: batcherAbi, functionName: "sweepMany", args: [items] });
  }
  return { to, data, authorizationList, items };
}

/** Fee the sponsor asks for, in the fee token: gas * gasPrice converted at `tokenPerEth`, plus a margin. */
export function quoteFee(gas: bigint, gasPrice: bigint, tokenPerEthE18: bigint, marginBps = 2000): bigint {
  const costWei = gas * gasPrice;
  return (costWei * tokenPerEthE18 * BigInt(10_000 + marginBps)) / (10n ** 18n * 10_000n);
}

/**
 * Auto-sweep loop. Scans with the view key; once `minPayments` are waiting, builds one batch and hands it to
 * `submit` (your sponsor or relayer). Holding pSpend here means this process is a hot wallet for the stealth funds.
 */
export async function autoSweepOnce(p: {
  client: PublicClient;
  keys: Pick<StealthKeys, "pView" | "PSpend" | "pSpend">;
  announcer?: Address;
  fromBlock?: bigint;
  minPayments: number;
  build: (found: Found[]) => Promise<SweepPlan>;
  submit: (plan: SweepPlan) => Promise<Hex>;
  isSwept: (f: Found) => Promise<boolean>;
}): Promise<{ pending: number; tx?: Hex }> {
  const all = await scan(p.client, p.keys, { announcer: p.announcer, fromBlock: p.fromBlock });
  const pending: Found[] = [];
  for (const f of all) if (!(await p.isSwept(f))) pending.push(f);
  if (pending.length < p.minPayments) return { pending: pending.length };
  const plan = await p.build(pending);
  return { pending: pending.length, tx: await p.submit(plan) };
}
