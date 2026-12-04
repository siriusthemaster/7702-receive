// TS helper for PrivateReceive7702 (EIP-7702 delegate) and PrivateReceiveModule (ERC-7579 executor).
import {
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

export const ANNOUNCER = "0x55649E01B5Df198D18D95b5cc5051630cfD45564" as Address;
export const REGISTRY = "0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538" as Address;
export const ETH_FEE = "0x0000000000000000000000000000000000000000" as Address;

export const announcementEvent = parseAbiItem(
  "event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)",
);

const ITEM = "(address stealth,address[] tokens,bool eth,uint256 deadline,bytes sig)";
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
export const drainAbi = parseAbi(["function drainNonce() view returns (uint256)"]);

export type Found = { stealthAddress: Address; stealthKey: Hex; blockNumber: bigint; metadata: Hex };
export type DrainItem = { stealth: Address; tokens: Address[]; eth: boolean; deadline: bigint; sig: Hex };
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

const DRAIN_TYPES = {
  Drain: [
    { name: "to", type: "address" },
    { name: "tokens", type: "address[]" },
    { name: "eth", type: "bool" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

/** EIP-712 Drain signature by the one-time key. Domain verifyingContract is the stealth address itself. */
export async function signDrain(p: {
  stealthKey: Hex;
  chainId: number;
  to: Address;
  tokens: Address[];
  eth: boolean;
  nonce: bigint;
  deadline: bigint;
}): Promise<DrainItem> {
  const acct = privateKeyToAccount(p.stealthKey);
  const sig = await acct.signTypedData({
    domain: { name: "EphemeralStealthDrain", version: "1", chainId: p.chainId, verifyingContract: acct.address },
    types: DRAIN_TYPES,
    primaryType: "Drain",
    message: { to: p.to, tokens: p.tokens, eth: p.eth, nonce: p.nonce, deadline: p.deadline },
  });
  return { stealth: acct.address, tokens: p.tokens, eth: p.eth, deadline: p.deadline, sig };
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
  items: DrainItem[];
};

/**
 * Build one sponsor transaction that sweeps many one-time addresses.
 * For each stealth address not yet delegated, the one-time key signs a 7702 authorization to DRAIN_IMPL.
 * All authorizations ride in the same type-4 tx, so N addresses cost one transaction.
 * target: { kind: "7702", account } sweeps into a 7702-upgraded EOA; { kind: "module", module, account } into an ERC-7579 account.
 */
export async function buildBatchSweep(p: {
  client: PublicClient;
  chainId: number;
  drainImpl: Address;
  target: { kind: "7702"; account: Address } | { kind: "module"; module: Address; account: Address };
  found: Pick<Found, "stealthKey">[];
  tokens: Address[];
  eth: boolean;
  fee: Fee;
  deadlineSec?: number;
  extraAuthorizations?: SignedAuthorization[];
}): Promise<SweepPlan> {
  const block = await p.client.getBlock();
  const deadline = block.timestamp + BigInt(p.deadlineSec ?? 3600);
  const items: DrainItem[] = [];
  const authorizationList = [...(p.extraAuthorizations ?? [])];
  for (const f of p.found) {
    const addr = privateKeyToAccount(f.stealthKey).address;
    let nonce = 0n;
    if (await isDelegatedTo(p.client, addr, p.drainImpl)) {
      nonce = (await p.client.readContract({ address: addr, abi: drainAbi, functionName: "drainNonce" })) as bigint;
    } else {
      const txNonce = await p.client.getTransactionCount({ address: addr });
      authorizationList.push(
        await signAuthorization({ privateKey: f.stealthKey, chainId: p.chainId, address: p.drainImpl, nonce: txNonce }),
      );
    }
    items.push(
      await signDrain({
        stealthKey: f.stealthKey,
        chainId: p.chainId,
        to: p.target.account,
        tokens: p.tokens,
        eth: p.eth,
        nonce,
        deadline,
      }),
    );
  }
  const data =
    p.target.kind === "7702"
      ? encodeFunctionData({ abi: delegateAbi, functionName: "batchSweep", args: [items, [], p.fee] })
      : encodeFunctionData({
          abi: moduleAbi,
          functionName: "batchSweep",
          args: [p.target.account, items, [], p.fee],
        });
  const to = p.target.kind === "7702" ? p.target.account : p.target.module;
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
