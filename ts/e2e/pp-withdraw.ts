// Privacy Pools withdrawal of the step-C deposit (0xbow legacy Sepolia ETH pool) to a fresh
// ERC-5564 stealth address, with a real Groth16 proof from @0xbow/privacy-pools-core-sdk.
//
//   npx tsx e2e/pp-withdraw.ts            # checks ASP, proves, submits through the 0xbow testnet relayer
//   MODE=self npx tsx e2e/pp-withdraw.ts  # same proof, but the demo deployer calls Entrypoint.relay (fee 0)
//   DRY_RUN=1 npx tsx e2e/pp-withdraw.ts  # everything except the submission
//
// Exit code 2 = ASP has not approved the label yet (prints the status; re-run later).
// Secrets (note, new change note, stealth spend data) stay in the git-ignored .demo-sepolia-notes.json.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import {
  createPublicClient, createWalletClient, http, parseAbi, encodeAbiParameters, decodeAbiParameters,
  getAddress, formatEther, type Address, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import {
  PrivacyPoolSDK, Circuits, getCommitment, calculateContext, generateMerkleProof,
} from "@0xbow/privacy-pools-core-sdk";
import { deriveStealthAddress, checkAnnouncement, stealthPrivateKey } from "../src/stealth.ts";

const RPC = process.env.RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
const ASP = process.env.ASP_URL ?? "https://dw.0xbow.io"; // 0xbow testnet ASP (legacy v1 pools)
const RELAYER = process.env.RELAYER_URL ?? "https://testnet-relayer.privacypools.com";
const MODE = (process.env.MODE ?? "relayer") as "relayer" | "self";
const DRY = !!process.env.DRY_RUN;
const MAX_SPEND = 2_000_000_000_000_000n; // 0.002 ETH cap for MODE=self (gas only)
const ENTRY = getAddress("0x34A2068192b1297f2a7f85D7D8CdE66F8F0921cB");
const POOL = getAddress("0x644d5A2554d36e27509254F32ccfeBe8cd58861f");
const ETH = getAddress("0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE");
const CHAIN_ID = 11155111;
const SECRETS = new URL("./.demo-sepolia-notes.json", import.meta.url);
const KEYS = new URL("./.demo-keys.json", import.meta.url);
const STATE = new URL("./pp-withdraw-sepolia-state.json", import.meta.url); // public data only

const poolAbi = parseAbi([
  "function SCOPE() view returns (uint256)",
  "function currentRoot() view returns (uint256)",
  "function currentTreeDepth() view returns (uint256)",
  "function roots(uint256) view returns (uint256)",
  "function nullifierHashes(uint256) view returns (bool)",
  "function WITHDRAWAL_VERIFIER() view returns (address)",
]);
const entryAbi = parseAbi([
  "function latestRoot() view returns (uint256)",
  "struct Withdrawal { address processooor; bytes data; }",
  "struct WithdrawProof { uint256[2] pA; uint256[2][2] pB; uint256[2] pC; uint256[8] pubSignals; }",
  "function relay(Withdrawal _withdrawal, WithdrawProof _proof, uint256 _scope)",
]);
const verifierAbi = parseAbi(["function verifyProof(uint256[2],uint256[2][2],uint256[2],uint256[8]) view returns (bool)"]);
const relayDataT = [{ type: "tuple", components: [{ name: "recipient", type: "address" }, { name: "feeRecipient", type: "address" }, { name: "relayFeeBPS", type: "uint256" }] }] as const;

const log = (...a: unknown[]) => console.log(`[${new Date().toISOString()}]`, ...a);
const jget = async (path: string, headers: Record<string, string> = {}) => {
  const r = await fetch(ASP + path, { headers });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${await r.text()}`);
  return r.json() as Promise<any>;
};
const jpost = async (url: string, body: unknown) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)) });
  const t = await r.text();
  let j: any; try { j = JSON.parse(t); } catch { j = { raw: t }; }
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status} ${t}`);
  return j;
};
const randField = () => {
  const SNARK = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
  const b = crypto.getRandomValues(new Uint8Array(32));
  return BigInt("0x" + Buffer.from(b).toString("hex")) % SNARK;
};

const secrets = JSON.parse(readFileSync(SECRETS, "utf8"));
const note = secrets.noteC as { nullifier: string; secret: string; label: string; value: string; pool: string };
const state: any = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const save = () => { writeFileSync(SECRETS, JSON.stringify(secrets, null, 2) + "\n", { mode: 0o600 }); writeFileSync(STATE, JSON.stringify(state, null, 2) + "\n"); };
const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });

if (state.withdrawTx) { log("already withdrawn:", state.withdrawTx); process.exit(0); }
if (getAddress(note.pool) !== POOL && note.pool.toLowerCase() !== POOL.toLowerCase()) log("note.pool:", note.pool);

const scope = await pub.readContract({ address: POOL, abi: poolAbi, functionName: "SCOPE" });
const value = BigInt(note.value), label = BigInt(note.label);
const commitment = getCommitment(value, label, BigInt(note.nullifier) as any, BigInt(note.secret) as any);
const spent = await pub.readContract({ address: POOL, abi: poolAbi, functionName: "nullifierHashes", args: [commitment.nullifierHash] });
if (spent) { log("nullifier already spent on-chain; nothing to do"); process.exit(0); }

// 1. ASP status for this label
const dep = (await jget(`/${CHAIN_ID}/public/deposits-by-label`, { "X-Pool-Scope": scope.toString(), "X-Labels": label.toString() }))[0];
log("ASP review status:", dep?.reviewStatus ?? "unknown (not indexed yet)", dep ? `deposit tx ${dep.txHash}` : "");
state.asp = { status: dep?.reviewStatus ?? "unknown", checkedAt: new Date().toISOString() };
if (dep?.reviewStatus !== "approved") {
  save();
  if (dep?.reviewStatus === "declined" || dep?.reviewStatus === "rejected") log("ASP rejected this label -> recovery path is ragequit (not automated here).");
  else log("Not approved yet. Re-run this command later; nothing was spent.");
  process.exit(2);
}

// 2. Merkle proofs: state tree (all commitments) and ASP tree (approved labels)
const leaves = await jget(`/${CHAIN_ID}/public/mt-leaves`, { "X-Pool-Scope": scope.toString() });
const stateLeaves = (leaves.stateTreeLeaves as string[]).map(BigInt);
const aspLeaves = (leaves.aspLeaves as string[]).map(BigInt);
const stateProof = generateMerkleProof(stateLeaves, commitment.hash);
const aspProof = generateMerkleProof(aspLeaves, label);
const [onchainState, onchainAsp] = await Promise.all([
  pub.readContract({ address: POOL, abi: poolAbi, functionName: "currentRoot" }),
  pub.readContract({ address: ENTRY, abi: entryAbi, functionName: "latestRoot" }),
]);
log("state root", stateProof.root === onchainState ? "== pool.currentRoot" : `!= pool.currentRoot (${stateProof.root} vs ${onchainState})`);
log("ASP root  ", aspProof.root === onchainAsp ? "== entrypoint.latestRoot" : `!= entrypoint.latestRoot (${aspProof.root} vs ${onchainAsp})`);
if (aspProof.root !== onchainAsp) throw new Error("ASP leaves do not match the on-chain ASP root yet; re-run later");
if (stateProof.root !== onchainState) {
  // the pool keeps 64 historic roots; accept any of them
  let known = false;
  for (let i = 0n; i < 64n && !known; i++) known = (await pub.readContract({ address: POOL, abi: poolAbi, functionName: "roots", args: [i] })) === stateProof.root;
  if (!known) throw new Error("state root not known by the pool; re-run later");
}

// 3. Fresh stealth recipient (ERC-5564 scheme 1, demo recipient keys)
if (!secrets.ppWithdraw?.recipient) {
  const pay = deriveStealthAddress(secrets.scheme1.metaAddress);
  const chk = checkAnnouncement(secrets.scheme1, { stealthAddress: pay.stealthAddress, ephemeralPublicKey: pay.ephemeralPublicKey, viewTag: pay.viewTag });
  if (!chk.match) throw new Error("stealth self-check failed");
  const sk = stealthPrivateKey(secrets.scheme1.pSpend, chk.sharedHash!);
  if (privateKeyToAccount(sk).address.toLowerCase() !== pay.stealthAddress.toLowerCase()) throw new Error("stealth key mismatch");
  secrets.ppWithdraw = { recipient: getAddress(pay.stealthAddress), ephemeralPublicKey: pay.ephemeralPublicKey, viewTag: pay.viewTag,
    newNullifier: randField().toString(), newSecret: randField().toString() };
  save();
}
const recipient = getAddress(secrets.ppWithdraw.recipient) as Address;
const bal0 = await pub.getBalance({ address: recipient });
if (bal0 !== 0n || (await pub.getTransactionCount({ address: recipient })) !== 0) throw new Error("recipient is not fresh");
log("recipient (fresh stealth, scheme 1):", recipient);

// 4. Withdrawal data: relayer quote (signed fee commitment) or self-relay with fee 0
let deployer: ReturnType<typeof privateKeyToAccount> | undefined;
let withdrawalData: Hex, feeCommitment: any;
if (MODE === "relayer") {
  const q = await jpost(`${RELAYER}/relayer/quote`, { chainId: CHAIN_ID, amount: value.toString(), asset: ETH, recipient, extraGas: false });
  if (!q.feeCommitment) throw new Error(`relayer quote without fee commitment: ${JSON.stringify(q)}`);
  feeCommitment = q.feeCommitment; withdrawalData = q.feeCommitment.withdrawalData;
  const [rd] = decodeAbiParameters(relayDataT, withdrawalData);
  if (getAddress(rd.recipient) !== recipient) throw new Error("relayer changed the recipient");
  if (rd.relayFeeBPS > 100n) throw new Error(`relay fee ${rd.relayFeeBPS} bps > pool max 100`);
  log(`relayer quote: ${rd.relayFeeBPS} bps to ${rd.feeRecipient}, expires ${new Date(q.feeCommitment.expiration).toISOString()}`);
  state.relay = { relayer: RELAYER, feeBPS: Number(rd.relayFeeBPS), feeRecipient: rd.feeRecipient };
} else {
  deployer = privateKeyToAccount(JSON.parse(readFileSync(KEYS, "utf8")).deployer);
  withdrawalData = encodeAbiParameters(relayDataT, [{ recipient, feeRecipient: deployer.address, relayFeeBPS: 0n }]);
  state.relay = { relayer: "self (demo deployer)", feeBPS: 0, feeRecipient: deployer.address };
}
const withdrawal = { processooor: ENTRY, data: withdrawalData };
const context = BigInt(calculateContext(withdrawal, scope as any));

// 5. Groth16 proof (full withdrawal: new commitment carries value 0)
const sdk = new PrivacyPoolSDK(new Circuits({ browser: false }));
const pad = (s: bigint[]) => { const p = [...s]; while (p.length < 32) p.push(0n); return p; };
const t0 = Date.now();
const wp = await sdk.proveWithdrawal(commitment, {
  context: context.toString() as any,
  withdrawalAmount: value,
  stateMerkleProof: { ...stateProof, siblings: pad(stateProof.siblings) },
  aspMerkleProof: { ...aspProof, siblings: pad(aspProof.siblings) },
  stateRoot: stateProof.root as any, stateTreeDepth: BigInt(stateProof.siblings.length),
  aspRoot: aspProof.root as any, aspTreeDepth: BigInt(aspProof.siblings.length),
  newNullifier: BigInt(secrets.ppWithdraw.newNullifier) as any, newSecret: BigInt(secrets.ppWithdraw.newSecret) as any,
} as any);
const proveMs = Date.now() - t0;
const okLocal = await sdk.verifyWithdrawal(wp);
const { proof, publicSignals } = wp as any;
const solProof = {
  pA: [BigInt(proof.pi_a[0]), BigInt(proof.pi_a[1])] as const,
  pB: [[BigInt(proof.pi_b[0][1]), BigInt(proof.pi_b[0][0])], [BigInt(proof.pi_b[1][1]), BigInt(proof.pi_b[1][0])]] as const,
  pC: [BigInt(proof.pi_c[0]), BigInt(proof.pi_c[1])] as const,
  pubSignals: (publicSignals as string[]).map(BigInt) as unknown as readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint],
};
const verifier = await pub.readContract({ address: POOL, abi: poolAbi, functionName: "WITHDRAWAL_VERIFIER" });
const okChain = await pub.readContract({ address: verifier, abi: verifierAbi, functionName: "verifyProof", args: [solProof.pA, solProof.pB as any, solProof.pC, solProof.pubSignals] });
log(`Groth16 proof in ${proveMs} ms; snarkjs verify=${okLocal}; on-chain verifier ${verifier} verifyProof=${okChain}`);
if (!okLocal || !okChain) throw new Error("proof does not verify");
state.proof = { proveMs, verifier, publicSignals, context: context.toString(), stateRoot: stateProof.root.toString(), aspRoot: aspProof.root.toString(), recipient };

// 6. Simulate Entrypoint.relay, then submit
await pub.simulateContract({ address: ENTRY, abi: entryAbi, functionName: "relay", args: [withdrawal, solProof as any, scope], account: deployer?.address ?? state.relay.feeRecipient });
log("Entrypoint.relay simulation: ok");
save();
if (DRY) { log("DRY_RUN: stopping before submission"); process.exit(0); }

let txHash: Hex;
if (MODE === "relayer") {
  const r = await jpost(`${RELAYER}/relayer/request`, { withdrawal, publicSignals, proof, scope: scope.toString(), chainId: CHAIN_ID, feeCommitment });
  log("relayer response:", JSON.stringify(r));
  if (!r.success || !r.txHash) throw new Error("relayer did not return a tx hash");
  txHash = r.txHash;
} else {
  const gasPrice = await pub.getGasPrice();
  if (gasPrice * 900_000n > MAX_SPEND) throw new Error("gas too expensive for the cap");
  const w = createWalletClient({ chain: sepolia, transport: http(RPC), account: deployer! });
  txHash = await w.writeContract({ address: ENTRY, abi: entryAbi, functionName: "relay", args: [withdrawal, solProof as any, scope], gas: 900_000n });
}
log("withdraw tx:", txHash);
const rc = await pub.waitForTransactionReceipt({ hash: txHash, timeout: 180_000 });
// read at the receipt block: the public RPC is load-balanced and "latest" can lag a node behind
const bal1 = await pub.getBalance({ address: recipient, blockNumber: rc.blockNumber });
const spentNow = await pub.readContract({ address: POOL, abi: poolAbi, functionName: "nullifierHashes", args: [commitment.nullifierHash], blockNumber: rc.blockNumber });
log(`status=${rc.status} gas=${rc.gasUsed} block=${rc.blockNumber}; recipient balance ${formatEther(bal1)} ETH; nullifier spent=${spentNow}`);
state.withdrawTx = txHash; state.receipt = { status: rc.status, gasUsed: rc.gasUsed.toString(), block: rc.blockNumber.toString(), from: rc.from };
state.recipientBalance = bal1.toString(); state.nullifierSpent = spentNow;
save();
process.exit(0); // snarkjs keeps worker threads alive
