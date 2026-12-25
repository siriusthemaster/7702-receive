// D-113: mainnet-fork E2E sweep invariants for 7702-receive and eph-relay v2.1, on a local anvil fork.
//
// Two sweep paths, each run against forked mainnet state:
//   A. 7702-receive: PinnedSweepEntry7702 plus the StealthSweep7702 delegate (deployed on the fork from contracts/out),
//      one sponsor type-4 transaction carrying the stealth key's authorization. Assets: ETH, USDT, USDC, DAI.
//   B. eph-relay v2.1: the DEPLOYED mainnet StealthForwarder and StealthDelegate (addresses from eph-relay
//      deployments/mainnet.json), DELEGATE pull mode, one relayer type-4 transaction. Assets: USDT, USDC, DAI.
//      The forwarder moves ERC-20s only, so ETH runs on path A only.
// Invariants checked per case:
//   1. 0 wei funding trace: the stealth address starts empty, never sends a transaction, receives no ETH from anyone
//      (token cases) or only the payer's ETH payments (ETH case; checked with callTracer on every fork transaction),
//      and ends with 0 wei and 0 token.
//   2. fee cap: a submitter cannot take more than the signed fee (path A: a raised fee breaks the signature; path B:
//      fee above the signed maxFee and fee above the protocol MAX_FEE_BPS both revert FeeTooHigh). The fee that is
//      taken lands exactly at the submitter, and the recipient gets exactly amount minus fee.
//   3. replay: the byte-identical sweep transaction sent again after the address is refilled reverts (path A:
//      BadNonce, path B: AlreadyExecuted) and leaves the refill untouched.
//   4. non-standard ERC-20: USDT transfer returns no data, USDC and DAI return true; both safe-transfer paths accept
//      all three and move exact amounts.
//
// Safety: anvil listens on 127.0.0.1 with --chain-id 31337, so no signature made here is valid on mainnet. The fork
// RPC is only read from. Keys are throwaway keys from fixed labels. Nothing is sent to a public network.
// Run: FORK_URL=<mainnet rpc> npx tsx e2e/forkSweepInvariants.ts   (optional FORK_BLOCK=<n>, OUT=<path>)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  concatHex,
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  defineChain,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  http,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
  type SignedAuthorization,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { PINNED_RUNTIME_CODEHASHES, runtimeCodeHash } from "../src/delegateGuard.js";
import { ETH_FEE, signSweep, type Sweep } from "../src/receive.js";
import { deriveStealthAddress, fromPrivateKeys, checkAnnouncement, stealthPrivateKey } from "../src/stealth.js";
import { FORK_ARTIFACTS, LOCAL_CHAIN_ID, startForkAnvil } from "./fork7702-8141.js";

/** eph-relay v2.1 on Ethereum mainnet (eph-relay deployments/mainnet.json, activated at block 26652215). */
export const EPH_RELAY_V21 = {
  forwarder: "0xC222b675EfA9aF8F0d4928a68855B6D41bc04C40",
  delegate: "0x9b638914f748BB16Bd165e939c8818faafdde0Cb",
  params: "0xEc1933F83b859d63774e03b8cC768cE272FbB49E",
} as const satisfies Record<string, Address>;
const MAX_FEE_BPS_PARAM = 7; // RelayerParams.Param.MAX_FEE_BPS

export type AssetName = "ETH" | "USDT" | "USDC" | "DAI";
export const TOKENS = {
  USDT: { address: "0xdAC17F958D2ee523a2206206994597C13D831ec7" as Address, decimals: 6 },
  USDC: { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address, decimals: 6 },
  DAI: { address: "0x6B175474E89094C44Da98b954EedeAC495271d0F" as Address, decimals: 18 },
} as const;
const TOKEN_NAMES = ["USDT", "USDC", "DAI"] as const;

const GAS_LIMIT = 500_000n;

// Abi for a transfer with no declared return, so the same call shape works for USDT (no return data) and the others.
const erc20Abi = parseAbi([
  "function transfer(address,uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
]);
const sweepTuple =
  "(address to,address[] tokens,bool sweepEth,address feeToken,uint256 fee,address feeRecipient,uint256 nonce,uint256 deadline)";
const entryAbi = parseAbi([`function sweep(address stealth, ${sweepTuple} s, bytes sig)`]);
const wTuple =
  "(address stealth,address token,uint256 amount,address recipient,uint256 maxFee,uint256 nonce,uint64 notBefore,uint64 deadline,address exclusiveRelayer,uint64 exclusiveUntil)";
const pTuple = "(uint8 mode,uint256 permitDeadline,uint8 v,bytes32 r,bytes32 s,uint256 permit2Nonce,uint256 permit2Deadline,bytes permit2Signature)";
const spTuple = "(address integrator,uint256 maxChargeWei,uint256 maxGasPrice,uint8 payIn,uint64 deadline,bytes signature)";
const forwarderAbi = parseAbi([
  `function withdraw(${wTuple} w, bytes stealthSig, ${pTuple} p, uint256 fee, ${spTuple} sp) returns (bytes32)`,
  `function hashWithdrawal(${wTuple} w) view returns (bytes32)`,
  "function executedAt(bytes32) view returns (uint64)",
]);
const delegateAbi = parseAbi(["function forwarder() view returns (address)"]);
const paramsAbi = parseAbi(["function get(uint8) view returns (uint256)"]);
/** Every custom error either path can raise, for decoding revert data. */
const errorsAbi = parseAbi([
  "error NotDelegated(address stealth)",
  "error DelegateCodeHashMismatch(address delegate, bytes32 codehash)",
  "error FeeNotToSponsor(address feeRecipient, address sponsor)",
  "error Expired()",
  "error BadNonce()",
  "error BadSignature()",
  "error TransferFailed(address token)",
  "error OneWithdrawalPerTx()",
  "error NotYet()",
  "error Exclusive()",
  "error AlreadyExecuted()",
  "error BadSigner()",
  "error FeeTooHigh()",
  "error DelegateFailed()",
]);

export type Withdrawal = {
  stealth: Address;
  token: Address;
  amount: bigint;
  recipient: Address;
  maxFee: bigint;
  nonce: bigint;
  notBefore: bigint;
  deadline: bigint;
  exclusiveRelayer: Address;
  exclusiveUntil: bigint;
};
const WITHDRAWAL_TYPES = {
  Withdrawal: [
    { name: "stealth", type: "address" },
    { name: "token", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "recipient", type: "address" },
    { name: "maxFee", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "notBefore", type: "uint64" },
    { name: "deadline", type: "uint64" },
    { name: "exclusiveRelayer", type: "address" },
    { name: "exclusiveUntil", type: "uint64" },
  ],
} as const;
const forwarderDomain = (chainId: number) => ({ name: "ephemeral StealthForwarder", version: "1", chainId, verifyingContract: EPH_RELAY_V21.forwarder });
const ZERO32 = `0x${"00".repeat(32)}` as Hex;
const DELEGATE_PULL = { mode: 2, permitDeadline: 0n, v: 0, r: ZERO32, s: ZERO32, permit2Nonce: 0n, permit2Deadline: 0n, permit2Signature: "0x" as Hex };
const NO_SPONSOR = { integrator: "0x0000000000000000000000000000000000000000" as Address, maxChargeWei: 0n, maxGasPrice: 0n, payIn: 0, deadline: 0n, signature: "0x" as Hex };

/** Throwaway key from a fixed label (deterministic runs, never funded anywhere but this local fork). */
const key = (label: string): Hex => keccak256(toHex(`D-113 throwaway ${label}`));

// ------------------------------------------------------------------------------------------------ fork gate
// The fork run needs a mainnet RPC. When it cannot run, the caller must SKIP LOUDLY (never report a pass), and when
// REQUIRE_FORK=1 is set it must FAIL instead of skipping.
export type GateEnv = { FORK_URL?: string; SKIP_LIVE?: string; REQUIRE_FORK?: string };
export type Gate = { run: true; forkUrl: string } | { run: false; mode: "skip" | "fail"; reason: string };
export type RpcProbe = (url: string) => Promise<{ ok: true } | { ok: false; reason: string }>;

/** Read-only probe: the RPC answers, is chain 1, and carries the eph-relay v2.1 forwarder code. Never echoes the URL. */
export const probeForkRpc: RpcProbe = async (url) => {
  const call = async (method: string, params: unknown[]) => {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = (await res.json()) as { result?: string; error?: { message?: string } };
    if (j.error || typeof j.result !== "string") throw new Error(`rpc error on ${method}: ${j.error?.message ?? "no result"}`);
    return j.result;
  };
  try {
    const chainId = await call("eth_chainId", []);
    if (BigInt(chainId) !== 1n) return { ok: false, reason: `fork RPC is chain ${BigInt(chainId)}, not mainnet` };
    const code = await call("eth_getCode", [EPH_RELAY_V21.forwarder, "latest"]);
    if (code === "0x") return { ok: false, reason: "fork RPC has no code at the eph-relay v2.1 StealthForwarder" };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `fork RPC unavailable: ${(e as Error).name === "TimeoutError" ? "timeout" : (e as Error).message.split("\n")[0]}` };
  }
};

export const artifactsBuilt = () => FORK_ARTIFACTS.every((p) => existsSync(new URL(`../../contracts/out/${p}`, import.meta.url)));

export async function forkGate(env: GateEnv, probe: RpcProbe = probeForkRpc, built: () => boolean = artifactsBuilt): Promise<Gate> {
  const no = (reason: string): Gate => ({ run: false, mode: env.REQUIRE_FORK === "1" ? "fail" : "skip", reason });
  if (env.SKIP_LIVE) return no("SKIP_LIVE is set");
  if (!env.FORK_URL) return no("FORK_URL is not set");
  if (!built()) return no("contracts/out is missing the sweep artifacts; run forge build in contracts/");
  const p = await probe(env.FORK_URL);
  if (!p.ok) return no(p.reason);
  return { run: true, forkUrl: env.FORK_URL };
}

export function gateBanner(g: Extract<Gate, { run: false }>): string {
  const bar = "!".repeat(96);
  const what = g.mode === "fail" ? "FAILED (REQUIRE_FORK=1)" : "SKIPPED, NOT PASSED";
  return `${bar}\n!! D-113 mainnet-fork sweep invariants ${what}: ${g.reason}\n!! No ETH, USDT, USDC or DAI fork invariant was checked in this run.\n${bar}`;
}

// ------------------------------------------------------------------------------------------------ result types
export type Neg = { status: "success" | "reverted"; revert: string; fundsUntouched: boolean };
export type CaseResult = {
  path: "7702-receive" | "eph-relay-v2.1";
  asset: AssetName;
  stealth: Address;
  amount: bigint;
  fee: bigint;
  startedEmpty: boolean;
  after: { stealthEth: bigint; stealthAsset: bigint; recipientGain: bigint; submitterAssetGain: bigint; stealthCode: Hex | undefined; stealthNonce: number };
  feeCap: Neg[]; // each negative names its case in `revert`
  feeCapCases: string[];
  replay: Neg;
  gasUsed: bigint;
};
export type FundingTrace = {
  stealth: Address;
  asset: AssetName;
  path: CaseResult["path"];
  blocksChecked: number;
  txsTraced: number;
  txsFromStealth: number;
  maxEthBalanceSeen: bigint;
  inboundEth: { from: Address; value: bigint; txHash: Hex }[];
};
export type InvariantResult = {
  fork: { url: "redacted"; block: string; localChainId: number; anvil: string; maxFeeBps: bigint };
  ephRelayWiring: { delegateForwarder: Address; digestMatchesOnChain: boolean };
  erc20ReturnData: Record<(typeof TOKEN_NAMES)[number], { decimals: number; transferReturn: Hex }>;
  cases: CaseResult[];
  funding: FundingTrace[];
};

// ------------------------------------------------------------------------------------------------ run
export async function runForkSweepInvariants(p: { port: number; forkUrl: string; forkBlock?: string }): Promise<InvariantResult> {
  const anvil = await startForkAnvil(p.port, p.forkUrl, p.forkBlock);
  const url = `http://127.0.0.1:${p.port}`;
  const chain = defineChain({ id: LOCAL_CHAIN_ID, name: "anvil-mainnet-fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [url] } } });
  const transport = http(url);
  const pub = createPublicClient({ chain, transport });
  const rpc = (method: string, params: unknown[]) => pub.request({ method: method as never, params: params as never });
  try {
    if ((await pub.getChainId()) !== LOCAL_CHAIN_ID) throw new Error("local chain id override did not apply");
    const forkBlock = await pub.getBlockNumber();
    const anvilVersion = String(await rpc("web3_clientVersion", []));
    for (const a of [EPH_RELAY_V21.forwarder, EPH_RELAY_V21.delegate, ...TOKEN_NAMES.map((t) => TOKENS[t].address)]) {
      if (!(await pub.getCode({ address: a }))) throw new Error(`fork has no code at ${a}`);
    }
    const delegateForwarder = getAddress(await pub.readContract({ address: EPH_RELAY_V21.delegate, abi: delegateAbi, functionName: "forwarder" }));
    if (delegateForwarder !== getAddress(EPH_RELAY_V21.forwarder)) throw new Error("mainnet StealthDelegate is not wired to the v2.1 forwarder");
    const maxFeeBps = await pub.readContract({ address: EPH_RELAY_V21.params, abi: paramsAbi, functionName: "get", args: [MAX_FEE_BPS_PARAM] });

    const sponsorAcct = privateKeyToAccount(key("sponsor 7702-receive"));
    const relayerAcct = privateKeyToAccount(key("relayer eph-relay"));
    const payerAcct = privateKeyToAccount(key("payer"));
    const receiver = privateKeyToAccount(key("receiver main")).address;
    for (const a of [sponsorAcct.address, relayerAcct.address, payerAcct.address]) await rpc("anvil_setBalance", [a, toHex(10n ** 20n)]);
    const sponsor = createWalletClient({ account: sponsorAcct, chain, transport });
    const relayer = createWalletClient({ account: relayerAcct, chain, transport });
    const payer = createWalletClient({ account: payerAcct, chain, transport });

    const bal = (a: Address, asset: AssetName, blockNumber?: bigint) =>
      asset === "ETH" ? pub.getBalance({ address: a, blockNumber }) : pub.readContract({ address: TOKENS[asset].address, abi: erc20Abi, functionName: "balanceOf", args: [a], blockNumber });
    const mined = async (hash: Hex, expect: "success" | "reverted", what: string) => {
      const r = await pub.waitForTransactionReceipt({ hash, pollingInterval: 50 });
      if (r.status !== expect) throw new Error(`${what}: expected ${expect}, got ${r.status}`);
      return r;
    };
    /** Why a mined, reverted call reverts: re-run it as eth_call on the post-state (negatives change no balances). */
    const revertOf = async (from: Address, to: Address, data: Hex, block: bigint) => {
      try {
        await pub.call({ account: from, to, data, blockNumber: block });
        return "no revert in replay call";
      } catch (e) {
        const msg = (e as Error).message;
        const m = /custom error (0x[0-9a-f]{8}):? ?([0-9a-f]*)/i.exec(msg) ?? /(0x[0-9a-f]{8})([0-9a-f]*)/i.exec(msg.slice(msg.indexOf("data")));
        if (!m) return `unknown: ${msg.split("\n")[0]}`;
        try {
          const d = decodeErrorResult({ abi: errorsAbi, data: `${m[1]}${m[2]}` as Hex });
          return `${d.errorName}(${(d.args ?? []).map(String).join(",")})`;
        } catch {
          return `undecoded ${m[1]}`;
        }
      }
    };

    // Payer holds real mainnet tokens (local state write only). Probe what each token's transfer returns.
    const erc20ReturnData = {} as InvariantResult["erc20ReturnData"];
    for (const t of TOKEN_NAMES) {
      const tok = TOKENS[t];
      await rpc("anvil_dealERC20", [payerAcct.address, tok.address, toHex(10_000n * 10n ** BigInt(tok.decimals))]);
      if ((await bal(payerAcct.address, t)) !== 10_000n * 10n ** BigInt(tok.decimals)) throw new Error(`anvil_dealERC20 did not fund the payer with ${t}`);
      const decimals = await pub.readContract({ address: tok.address, abi: erc20Abi, functionName: "decimals" });
      const ret = await pub.call({ account: payerAcct.address, to: tok.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [receiver, 1n] }) });
      erc20ReturnData[t] = { decimals, transferReturn: ret.data ?? "0x" };
    }

    // One fresh ERC-5564 one-time address per case, found and keyed the receiver's way (view tag check, then key).
    const keys = fromPrivateKeys(key("receiver spend"), key("receiver view"));
    const freshStealth = (label: string) => {
      const pm = deriveStealthAddress(keys.metaAddress, key(`eph ${label}`));
      const m = checkAnnouncement(keys, { stealthAddress: pm.stealthAddress, ephemeralPublicKey: pm.ephemeralPublicKey, viewTag: pm.viewTag });
      if (!m.match) throw new Error("view key did not match");
      const stealthKey = stealthPrivateKey(keys.pSpend, m.sharedHash!);
      const stealth = getAddress(pm.stealthAddress);
      if (privateKeyToAccount(stealthKey).address !== stealth) throw new Error("derived key does not control the stealth address");
      return { stealth, stealthKey };
    };
    const isEmpty = async (a: Address, asset: AssetName) =>
      (await pub.getBalance({ address: a })) === 0n && (await bal(a, asset)) === 0n && !(await pub.getCode({ address: a })) && (await pub.getTransactionCount({ address: a })) === 0;
    const pay = async (to: Address, asset: AssetName, amount: bigint) =>
      mined(
        asset === "ETH"
          ? await payer.sendTransaction({ to, value: amount })
          : await payer.writeContract({ address: TOKENS[asset].address, abi: erc20Abi, functionName: "transfer", args: [to, amount] }),
        "success",
        `pay ${asset}`,
      );
    const auth = (stealthKey: Hex, address: Address): Promise<SignedAuthorization> => privateKeyToAccount(stealthKey).signAuthorization({ address, chainId: LOCAL_CHAIN_ID, nonce: 0 });
    const unit = (asset: AssetName) => 10n ** BigInt(asset === "ETH" ? 18 : TOKENS[asset].decimals);

    // Path A setup: deploy the reviewed delegate and the pinned entry on the fork.
    const art = (pth: string) => JSON.parse(readFileSync(new URL(`../../contracts/out/${pth}`, import.meta.url), "utf8"));
    const pin = PINNED_RUNTIME_CODEHASHES.StealthSweep7702 as Hex;
    const deploy = async (bytecode: Hex) => getAddress((await mined(await sponsor.sendTransaction({ data: bytecode }), "success", "deploy")).contractAddress!);
    const sweepDelegate = await deploy(art(FORK_ARTIFACTS[0]!).bytecode.object);
    const entry = await deploy(concatHex([art(FORK_ARTIFACTS[1]!).bytecode.object, encodeAbiParameters([{ type: "bytes32" }], [pin])]));
    if (runtimeCodeHash((await pub.getCode({ address: sweepDelegate }))!) !== pin) throw new Error("deployed delegate does not match the pin");

    const cases: CaseResult[] = [];
    const tracked: { stealth: Address; asset: AssetName; path: CaseResult["path"] }[] = [];

    // ---------------------------------------------------------------- path A: 7702-receive
    for (const asset of ["ETH", ...TOKEN_NAMES] as AssetName[]) {
      const { stealth, stealthKey } = freshStealth(`7702-receive ${asset}`);
      tracked.push({ stealth, asset, path: "7702-receive" });
      const startedEmpty = await isEmpty(stealth, asset);
      const amount = asset === "ETH" ? unit(asset) / 2n : 100n * unit(asset);
      const fee = asset === "ETH" ? unit(asset) / 1000n : unit(asset);
      await pay(stealth, asset, amount);
      const tokenAddr = asset === "ETH" ? undefined : TOKENS[asset].address;
      const sw: Sweep = { to: receiver, tokens: tokenAddr ? [tokenAddr] : [], sweepEth: asset === "ETH", feeToken: tokenAddr ?? ETH_FEE, fee, feeRecipient: sponsorAcct.address, nonce: 0n, deadline: 2n ** 40n };
      const it = await signSweep({ stealthKey, chainId: LOCAL_CHAIN_ID, sweep: sw });
      const a0 = await auth(stealthKey, sweepDelegate);
      const callData = (s: Sweep) => encodeFunctionData({ abi: entryAbi, functionName: "sweep", args: [stealth, s, it.sig] });

      // fee cap: the sponsor raises the fee by 1 unit of the smallest denomination. The signature no longer covers it.
      const raised = callData({ ...sw, fee: fee + 1n });
      const rRaised = await mined(await sponsor.sendTransaction({ authorizationList: [a0], to: entry, data: raised, gas: GAS_LIMIT }), "reverted", `${asset} raised fee`);
      const feeCap: Neg[] = [{ status: rRaised.status, revert: await revertOf(sponsorAcct.address, entry, raised, rRaised.blockNumber), fundsUntouched: (await bal(stealth, asset)) === amount }];

      // happy path (delegation is already in place from the reverted tx; send the same authorization again anyway,
      // which the node skips as a used nonce, so the bytes match what a wallet would send)
      const data = callData(sw);
      const rcpt0 = await bal(receiver, asset);
      const sp0 = await bal(sponsorAcct.address, asset);
      const rOk = await mined(await sponsor.sendTransaction({ authorizationList: [a0], to: entry, data, gas: GAS_LIMIT }), "success", `${asset} sweep`);
      const gasCost = rOk.gasUsed * rOk.effectiveGasPrice;
      const after = {
        stealthEth: await pub.getBalance({ address: stealth }),
        stealthAsset: await bal(stealth, asset),
        recipientGain: (await bal(receiver, asset)) - rcpt0,
        submitterAssetGain: (await bal(sponsorAcct.address, asset)) - sp0 + (asset === "ETH" ? gasCost : 0n),
        stealthCode: await pub.getCode({ address: stealth }),
        stealthNonce: await pub.getTransactionCount({ address: stealth }),
      };

      // replay: refill, then send the byte-identical sweep transaction again.
      const refill = amount / 10n;
      await pay(stealth, asset, refill);
      const rRep = await mined(await sponsor.sendTransaction({ authorizationList: [a0], to: entry, data, gas: GAS_LIMIT }), "reverted", `${asset} replay`);
      const replay: Neg = { status: rRep.status, revert: await revertOf(sponsorAcct.address, entry, data, rRep.blockNumber), fundsUntouched: (await bal(stealth, asset)) === refill };
      cases.push({ path: "7702-receive", asset, stealth, amount, fee, startedEmpty, after, feeCap, feeCapCases: ["signed fee raised by 1"], replay, gasUsed: rOk.gasUsed });
    }

    // ---------------------------------------------------------------- path B: eph-relay v2.1 (deployed mainnet code)
    let digestMatchesOnChain = true;
    for (const asset of TOKEN_NAMES) {
      const tok = TOKENS[asset].address;
      const { stealth, stealthKey } = freshStealth(`eph-relay ${asset}`);
      tracked.push({ stealth, asset, path: "eph-relay-v2.1" });
      const startedEmpty = await isEmpty(stealth, asset);
      const amount = 100n * unit(asset);
      await pay(stealth, asset, amount);
      const stealthAcct = privateKeyToAccount(stealthKey);
      const sign = async (w: Withdrawal) => {
        const sig = await stealthAcct.signTypedData({ domain: forwarderDomain(LOCAL_CHAIN_ID), types: WITHDRAWAL_TYPES, primaryType: "Withdrawal", message: w });
        const onChain = await pub.readContract({ address: EPH_RELAY_V21.forwarder, abi: forwarderAbi, functionName: "hashWithdrawal", args: [w] });
        if (onChain !== hashTypedData({ domain: forwarderDomain(LOCAL_CHAIN_ID), types: WITHDRAWAL_TYPES, primaryType: "Withdrawal", message: w })) digestMatchesOnChain = false;
        return sig;
      };
      const base = { stealth, token: tok, amount, recipient: receiver, notBefore: 0n, deadline: 2n ** 40n, exclusiveRelayer: "0x0000000000000000000000000000000000000000" as Address, exclusiveUntil: 0n };
      const w: Withdrawal = { ...base, maxFee: amount / 100n, nonce: BigInt(keccak256(toHex(`D-113 salt ${asset}`))) };
      const wSig = await sign(w);
      const a0 = await auth(stealthKey, EPH_RELAY_V21.delegate);
      const wd = (ww: Withdrawal, sig: Hex, fee: bigint) => encodeFunctionData({ abi: forwarderAbi, functionName: "withdraw", args: [ww, sig, DELEGATE_PULL, fee, NO_SPONSOR] });
      const neg = async (data: Hex, what: string, withAuth: boolean): Promise<Neg> => {
        const r = await mined(await relayer.sendTransaction({ authorizationList: withAuth ? [a0] : undefined, to: EPH_RELAY_V21.forwarder, data, gas: GAS_LIMIT }), "reverted", `${asset} ${what}`);
        return { status: r.status, revert: await revertOf(relayerAcct.address, EPH_RELAY_V21.forwarder, data, r.blockNumber), fundsUntouched: (await bal(stealth, asset)) === amount };
      };

      // fee cap 1: fee one unit above the signed maxFee. Fee cap 2: a withdrawal signed with maxFee = amount, relayer
      // takes one unit more than MAX_FEE_BPS of the amount.
      const feeCap = [await neg(wd(w, wSig, w.maxFee + 1n), "fee above maxFee", true)];
      const wWide: Withdrawal = { ...base, maxFee: amount, nonce: BigInt(keccak256(toHex(`D-113 salt wide ${asset}`))) };
      feeCap.push(await neg(wd(wWide, await sign(wWide), (amount * maxFeeBps) / 10_000n + 1n), "fee above MAX_FEE_BPS", false));

      const fee = w.maxFee; // 1%, under the 3% protocol cap read from the fork
      const data = wd(w, wSig, fee);
      const rcpt0 = await bal(receiver, asset);
      const rl0 = await bal(relayerAcct.address, asset);
      const rOk = await mined(await relayer.sendTransaction({ authorizationList: [a0], to: EPH_RELAY_V21.forwarder, data, gas: GAS_LIMIT }), "success", `${asset} withdraw`);
      const after = {
        stealthEth: await pub.getBalance({ address: stealth }),
        stealthAsset: await bal(stealth, asset),
        recipientGain: (await bal(receiver, asset)) - rcpt0,
        submitterAssetGain: (await bal(relayerAcct.address, asset)) - rl0,
        stealthCode: await pub.getCode({ address: stealth }),
        stealthNonce: await pub.getTransactionCount({ address: stealth }),
      };
      const digest = await pub.readContract({ address: EPH_RELAY_V21.forwarder, abi: forwarderAbi, functionName: "hashWithdrawal", args: [w] });
      if ((await pub.readContract({ address: EPH_RELAY_V21.forwarder, abi: forwarderAbi, functionName: "executedAt", args: [digest] })) === 0n) throw new Error("executedAt not recorded");

      // replay: refill with the same amount (so only replay protection can stop it), then the byte-identical tx again.
      await pay(stealth, asset, amount);
      const rRep = await mined(await relayer.sendTransaction({ authorizationList: [a0], to: EPH_RELAY_V21.forwarder, data, gas: GAS_LIMIT }), "reverted", `${asset} replay`);
      const replay: Neg = { status: rRep.status, revert: await revertOf(relayerAcct.address, EPH_RELAY_V21.forwarder, data, rRep.blockNumber), fundsUntouched: (await bal(stealth, asset)) === amount };
      cases.push({ path: "eph-relay-v2.1", asset, stealth, amount, fee, startedEmpty, after, feeCap, feeCapCases: ["fee above signed maxFee", `fee above MAX_FEE_BPS (${maxFeeBps})`], replay, gasUsed: rOk.gasUsed });
    }

    // ---------------------------------------------------------------- 0 wei funding trace over every fork block
    const end = await pub.getBlockNumber();
    type Call = { from: Address; to?: Address; value?: Hex; calls?: Call[] };
    const inbound = new Map<Address, FundingTrace["inboundEth"]>(tracked.map((t) => [t.stealth, []]));
    const fromStealth = new Map<Address, number>(tracked.map((t) => [t.stealth, 0]));
    let txsTraced = 0;
    for (let b = forkBlock + 1n; b <= end; b++) {
      const blk = await pub.getBlock({ blockNumber: b, includeTransactions: true });
      for (const tx of blk.transactions) {
        const f = getAddress(tx.from);
        if (fromStealth.has(f)) fromStealth.set(f, fromStealth.get(f)! + 1);
        const root = (await rpc("debug_traceTransaction", [tx.hash, { tracer: "callTracer" }])) as Call;
        txsTraced++;
        const walk = (c: Call) => {
          const to = c.to ? getAddress(c.to) : undefined;
          if (to && inbound.has(to) && c.value && BigInt(c.value) > 0n) inbound.get(to)!.push({ from: getAddress(c.from), value: BigInt(c.value), txHash: tx.hash });
          for (const s of c.calls ?? []) walk(s);
        };
        walk(root);
      }
    }
    const funding: FundingTrace[] = [];
    for (const t of tracked) {
      let maxEth = 0n;
      for (let b = forkBlock; b <= end; b++) {
        const e = await pub.getBalance({ address: t.stealth, blockNumber: b });
        if (e > maxEth) maxEth = e;
      }
      funding.push({ ...t, blocksChecked: Number(end - forkBlock + 1n), txsTraced, txsFromStealth: fromStealth.get(t.stealth)!, maxEthBalanceSeen: maxEth, inboundEth: inbound.get(t.stealth)! });
    }

    return {
      fork: { url: "redacted", block: forkBlock.toString(), localChainId: LOCAL_CHAIN_ID, anvil: anvilVersion, maxFeeBps },
      ephRelayWiring: { delegateForwarder, digestMatchesOnChain },
      erc20ReturnData,
      cases,
      funding,
    };
  } finally {
    anvil.kill();
  }
}

export const toJson = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2);

if (import.meta.url === `file://${process.argv[1]}`) {
  const g = await forkGate({ FORK_URL: process.env.FORK_URL, SKIP_LIVE: process.env.SKIP_LIVE, REQUIRE_FORK: process.env.REQUIRE_FORK });
  if (!g.run) {
    console.error(gateBanner(g));
    process.exit(g.mode === "fail" ? 1 : 2); // 2: skipped, never 0
  }
  const r = await runForkSweepInvariants({ port: Number(process.env.PORT ?? 9900 + Math.floor(Math.random() * 90)), forkUrl: g.forkUrl, forkBlock: process.env.FORK_BLOCK });
  const out = process.env.OUT ?? new URL("./fork-sweep-invariants.json", import.meta.url).pathname;
  writeFileSync(out, toJson({ task: "D-113", label: "measured on a local anvil mainnet fork (chain id overridden to 31337); not mainnet, not devnet", ...r }) + "\n");
  console.log(toJson(r));
  console.log(`wrote ${out}`);
}
