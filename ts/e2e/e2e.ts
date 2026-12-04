// Local end-to-end on anvil (--hardfork prague). Throwaway keys only, nothing leaves localhost.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import {
  createPublicClient,
  createWalletClient,
  formatEther,
  formatUnits,
  http,
  encodeAbiParameters,
  encodeFunctionData,
  parseAbi,
  parseAbiItem,
  parseEther,
  type Address,
  type Hex,
} from "viem";
import { foundry } from "viem/chains";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { deriveStealthAddress, generateStealthKeys, type StealthKeys } from "../src/stealth.js";
import { buildUserOp, entryPointAbi, handleOpsData, sweepCallData, type PermitItem } from "../src/aa.js";
import {
  ANNOUNCER,
  REGISTRY,
  autoSweepOnce,
  buildBatchSweep,
  delegateAbi,
  moduleAbi,
  isDelegatedTo,
  quoteFee,
  scan,
  signItems,
  type Found,
  type SweepPlan,
} from "../src/receive.js";

const OUT = new URL("../../contracts/out/", import.meta.url);
const art = (file: string, name: string) => {
  const j = JSON.parse(readFileSync(new URL(`${file}/${name}.json`, OUT), "utf8"));
  return { abi: j.abi, bytecode: j.bytecode.object as Hex, deployed: j.deployedBytecode.object as Hex };
};

const PORT = Number(process.env.PORT ?? 8600 + Math.floor(Math.random() * 300));
const RPC = `http://127.0.0.1:${PORT}`;
// anvil's public dev account 0, used only as deployer + sponsor on this throwaway chain
const SPONSOR_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;

const anvil = spawn(process.env.ANVIL ?? "anvil", ["--hardfork", "prague", "--port", String(PORT), "--silent"], {
  stdio: "ignore",
});
const log = (...a: unknown[]) => console.log(...a);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const encodeFunctionDataLocal = (abi: any, functionName: string, args: unknown[]) => encodeFunctionData({ abi, functionName, args } as never);

async function main() {
  const chain = { ...foundry, rpcUrls: { default: { http: [RPC] } } };
  const pub = createPublicClient({ chain, transport: http(RPC) });
  for (let i = 0; i < 50; i++) {
    try {
      await pub.getChainId();
      break;
    } catch {
      await sleep(100);
    }
  }
  const chainId = await pub.getChainId();
  const wallet = (key: Hex) => createWalletClient({ chain, transport: http(RPC), account: privateKeyToAccount(key) });
  const sponsor = wallet(SPONSOR_KEY);
  const sponsorAddr = sponsor.account.address;

  const deploy = async (a: ReturnType<typeof art>, args: unknown[] = []) => {
    const hash = await sponsor.deployContract({ abi: a.abi, bytecode: a.bytecode, args });
    const r = await pub.waitForTransactionReceipt({ hash });
    return r.contractAddress! as Address;
  };

  // Canonical ERC-6538 registry + ERC-5564 announcer addresses, local copies of the code.
  const reg = art("ERC6538Registry.sol", "ERC6538Registry");
  const ann = art("ERC5564Announcer.sol", "ERC5564Announcer");
  await pub.request({ method: "anvil_setCode" as never, params: [REGISTRY, reg.deployed] as never });
  await pub.request({ method: "anvil_setCode" as never, params: [ANNOUNCER, ann.deployed] as never });

  const sweepImpl = await deploy(art("StealthSweep7702.sol", "StealthSweep7702"));
  const delegateImpl = await deploy(art("PrivateReceive7702.sol", "PrivateReceive7702"), [sweepImpl, REGISTRY]);
  const module = await deploy(art("PrivateReceiveModule.sol", "PrivateReceiveModule"), [sweepImpl, REGISTRY]);
  const tokenArt = art("MockERC20Permit.sol", "MockERC20Permit");
  const usdc = await deploy(tokenArt, ["USD Coin", "USDC"]);
  log(`chain ${chainId} | sweepImpl ${sweepImpl} | delegate ${delegateImpl} | module ${module} | USDC ${usdc}`);

  const erc20 = parseAbi([
    "function mint(address,uint256)",
    "function balanceOf(address) view returns (uint256)",
  ]);
  const registryAbi = parseAbi(["function stealthMetaAddressOf(address,uint256) view returns (bytes)"]);
  const announcerAbi = parseAbi(["function announce(uint256,address,bytes,bytes)"]);
  const bal = (a: Address) => pub.readContract({ address: usdc, abi: erc20, functionName: "balanceOf", args: [a] });
  const fund = async (to: Address, eth: string) =>
    pub.waitForTransactionReceipt({ hash: await sponsor.sendTransaction({ to, value: parseEther(eth) }) });

  // ---------- A. 7702-upgraded EOA ----------
  const mainKey = generatePrivateKey();
  const main = wallet(mainKey);
  const mainAddr = main.account.address;
  await fund(mainAddr, "0.01");
  const keysA = generateStealthKeys();
  // EOA upgrades itself and registers its meta-address in one self-sent type-4 tx.
  const selfAuth = await main.signAuthorization({ contractAddress: delegateImpl, executor: "self" });
  let h = await main.writeContract({
    address: mainAddr,
    abi: delegateAbi,
    functionName: "setup",
    args: [keysA.metaAddress, 100, "0x0000000000000000000000000000000000000000"],
    authorizationList: [selfAuth],
  });
  await pub.waitForTransactionReceipt({ hash: h });
  assert.ok(await isDelegatedTo(pub, mainAddr, delegateImpl));
  const regMeta = await pub.readContract({ address: REGISTRY, abi: registryAbi, functionName: "stealthMetaAddressOf", args: [mainAddr, 1n] });
  assert.equal(regMeta.toLowerCase(), keysA.metaAddress.toLowerCase());
  log(`A  main EOA ${mainAddr} upgraded via 7702, meta-address registered in ERC-6538, fee cap 1%`);

  // Payer looks up the meta-address in the registry and pays N fresh one-time addresses.
  const payerKey = generatePrivateKey();
  const payer = wallet(payerKey);
  await fund(payer.account.address, "1");
  const pay = async (meta: Hex, usdcAmt: bigint, ethAmt: string) => {
    const p = deriveStealthAddress(meta);
    await pub.waitForTransactionReceipt({
      hash: await sponsor.writeContract({ address: usdc, abi: erc20, functionName: "mint", args: [p.stealthAddress, usdcAmt] }),
    });
    if (ethAmt !== "0")
      await pub.waitForTransactionReceipt({ hash: await payer.sendTransaction({ to: p.stealthAddress, value: parseEther(ethAmt) }) });
    const tag = ("0x" + p.viewTag.toString(16).padStart(2, "0")) as Hex;
    await pub.waitForTransactionReceipt({
      hash: await payer.writeContract({
        address: ANNOUNCER,
        abi: announcerAbi,
        functionName: "announce",
        args: [1n, p.stealthAddress, p.ephemeralPublicKey, tag],
      }),
    });
    return p.stealthAddress;
  };

  const fromBlockA = await pub.getBlockNumber();
  for (const amt of [100n, 40n, 60n]) await pay(regMeta, amt * 10n ** 6n, "0.002");
  const decoyKeys = generateStealthKeys();
  await pay(decoyKeys.metaAddress, 999n * 10n ** 6n, "0"); // someone else's payment, must not match

  const foundA = await scan(pub, keysA, { fromBlock: fromBlockA });
  assert.equal(foundA.length, 3);
  log(`A  scan: ${foundA.length} payments found with the view key (1 decoy ignored)`);

  const sweepWithFee = async (plan0: () => Promise<SweepPlan>, rebuild: (fee: bigint) => Promise<SweepPlan>, cap: bigint) => {
    const draft = await plan0();
    const gas = await pub.estimateGas({ account: sponsorAddr, to: draft.to, data: draft.data, authorizationList: draft.authorizationList });
    const gasPrice = await pub.getGasPrice();
    let fee = quoteFee(gas, gasPrice, 3000n * 10n ** 6n); // assume 3000 USDC per ETH
    if (fee > cap) fee = cap;
    const plan = await rebuild(fee);
    const hash = await sponsor.sendTransaction({ to: plan.to, data: plan.data, authorizationList: plan.authorizationList });
    const r = await pub.waitForTransactionReceipt({ hash });
    assert.equal(r.status, "success");
    return { r, fee, plan };
  };

  const tokens = [usdc];
  const planA = (found: Pick<Found, "stealthKey">[]) => (fee: bigint) =>
    buildBatchSweep({ client: pub, chainId, sweepImpl, target: { kind: "7702", account: mainAddr }, found, tokens, eth: true, fee: { token: usdc, amount: fee } });

  const ethBefore = await pub.getBalance({ address: mainAddr });
  const sA = await sweepWithFee(() => planA(foundA)(0n), planA(foundA), (200n * 10n ** 6n) / 100n);
  assert.equal(sA.plan.authorizationList.length, 3);
  const mainUsdc = await bal(mainAddr);
  assert.equal(mainUsdc, 200n * 10n ** 6n - sA.fee);
  assert.equal(await bal(sponsorAddr), sA.fee);
  assert.equal((await pub.getBalance({ address: mainAddr })) - ethBefore, parseEther("0.006"));
  for (const f of foundA) {
    assert.equal(await bal(f.stealthAddress), 0n);
    assert.equal(await pub.getBalance({ address: f.stealthAddress }), 0n);
  }
  log(
    `A  ONE sponsor tx swept 3 one-time addresses (3 authorizations): gas ${sA.r.gasUsed}, ` +
      `${sA.r.gasUsed / 3n}/address | main got ${formatUnits(mainUsdc, 6)} USDC + 0.006 ETH | sponsor fee ${formatUnits(sA.fee, 6)} USDC | stealth ETH needed: 0`,
  );

  // Round 2 with the auto-sweep helper: waits until 2 new payments are pending, then sweeps them.
  const fromBlockA2 = await pub.getBlockNumber();
  await pay(regMeta, 15n * 10n ** 6n, "0");
  const isSwept = async (f: Found) => (await bal(f.stealthAddress)) === 0n && (await pub.getBalance({ address: f.stealthAddress })) === 0n;
  const submit = async (plan: SweepPlan) => {
    const hash = await sponsor.sendTransaction({ to: plan.to, data: plan.data, authorizationList: plan.authorizationList });
    assert.equal((await pub.waitForTransactionReceipt({ hash })).status, "success");
    return hash;
  };
  const r1 = await autoSweepOnce({ client: pub, keys: keysA, fromBlock: fromBlockA2, minPayments: 2, isSwept, submit, build: (f) => planA(f)(0n) });
  assert.equal(r1.tx, undefined);
  await pay(regMeta, 25n * 10n ** 6n, "0");
  const r2 = await autoSweepOnce({ client: pub, keys: keysA, fromBlock: fromBlockA2, minPayments: 2, isSwept, submit, build: (f) => planA(f)(0n) });
  assert.ok(r2.tx);
  assert.equal(await bal(mainAddr), mainUsdc + 40n * 10n ** 6n);
  log(`A  auto-sweep: 1 pending -> waited; 2 pending -> swept in one tx (fee 0, policy allows it)`);

  // ---------- B. ERC-7579 smart account with the executor module ----------
  const ownerKey = generatePrivateKey();
  const owner = wallet(ownerKey);
  await fund(owner.account.address, "0.01");
  const acctArt = art("MockAccount7579.sol", "MockAccount7579");
  const acct = await deploy(acctArt, [owner.account.address]);
  const keysB: StealthKeys = generateStealthKeys();
  const initData = encodeAbiParameters(
    [{ type: "bytes" }, { type: "uint16" }, { type: "address" }],
    [keysB.metaAddress, 50, sponsorAddr], // 0.5% cap, only this sponsor
  );
  h = await owner.writeContract({ address: acct, abi: acctArt.abi, functionName: "installModule", args: [2n, module, initData] });
  await pub.waitForTransactionReceipt({ hash: h });
  const regB = await pub.readContract({ address: REGISTRY, abi: registryAbi, functionName: "stealthMetaAddressOf", args: [acct, 1n] });
  assert.equal(regB.toLowerCase(), keysB.metaAddress.toLowerCase());
  log(`B  ERC-7579 account ${acct}: module installed, meta-address registered through executeFromExecutor`);

  const fromBlockB = await pub.getBlockNumber();
  for (const amt of [300n, 200n, 500n, 1000n]) await pay(regB, amt * 10n ** 6n, "0");
  const foundB = await scan(pub, keysB, { fromBlock: fromBlockB });
  assert.equal(foundB.length, 4);
  const planB = (fee: bigint) =>
    buildBatchSweep({ client: pub, chainId, sweepImpl, target: { kind: "module", module, account: acct }, found: foundB, tokens, eth: false, fee: { token: usdc, amount: fee } });
  const sponsorUsdc0 = await bal(sponsorAddr);
  const sB = await sweepWithFee(() => planB(0n), planB, (2000n * 10n ** 6n) / 200n);
  assert.equal(await bal(acct), 2000n * 10n ** 6n - sB.fee);
  assert.equal((await bal(sponsorAddr)) - sponsorUsdc0, sB.fee);
  log(
    `B  ONE sponsor tx swept 4 one-time addresses into the smart account: gas ${sB.r.gasUsed}, ${sB.r.gasUsed / 4n}/address | ` +
      `account got ${formatUnits(await bal(acct), 6)} USDC | sponsor fee ${formatUnits(sB.fee, 6)} USDC`,
  );

  // Negative: a different sponsor is refused by the account's policy.
  const rogueKey = generatePrivateKey();
  const rogue = wallet(rogueKey);
  await fund(rogue.account.address, "0.01");
  const fromBlockB2 = await pub.getBlockNumber();
  await pay(regB, 10n * 10n ** 6n, "0");
  const foundB2 = await scan(pub, keysB, { fromBlock: fromBlockB2 });
  const planRogue = await buildBatchSweep({ client: pub, chainId, sweepImpl, target: { kind: "module", module, account: acct }, found: foundB2, tokens, eth: false, fee: { token: usdc, amount: 1n } });
  await assert.rejects(
    rogue.sendTransaction({ to: planRogue.to, data: planRogue.data, authorizationList: planRogue.authorizationList, gas: 500_000n }).then((hash) =>
      pub.waitForTransactionReceipt({ hash }).then((r) => {
        if (r.status !== "success") throw new Error("reverted");
      }),
    ),
  );
  log(`B  rogue sponsor asking for a fee: reverted, account policy names one sponsor (reason covered in forge test_sponsorAllowlist)`);

  // ---------- C. Real Kernel v4 account + real EntryPoint v0.8 + SweepPaymaster, local bundler ----------
  const ep = await deploy(art("EntryPoint.sol", "EntryPoint"));
  const uups = await deploy(art("KernelUUPS.sol", "KernelUUPS"), [ep]);
  const kEcdsa = await deploy(art("KernelImmutableECDSA.sol", "KernelImmutableECDSA"), [ep]);
  const factory = await deploy(art("KernelFactory.sol", "KernelFactory"), [uups, kEcdsa]);
  const batchSweepSel = "0x" + (await import("viem")).toFunctionSelector(moduleAbi[0] as never).slice(2);
  const pmArt = art("SweepPaymaster.sol", "SweepPaymaster");
  const pm = await deploy(pmArt, [ep, module, batchSweepSel, usdc, 100_000n]);
  await pub.waitForTransactionReceipt({ hash: await sponsor.writeContract({ address: pm, abi: pmArt.abi, functionName: "deposit", value: parseEther("1") }) });

  const ownerCKey = generatePrivateKey();
  const ownerC = privateKeyToAccount(ownerCKey).address;
  const keysC = generateStealthKeys();
  const factoryAbi = parseAbi([
    "struct Install { uint256 moduleType; address module; bytes moduleData; bytes internalData; }",
    "function deployECDSA(address signer, Install[] initialPackages, uint256 nonce) payable returns (address)",
    "function getECDSAAddress(address signer, Install[] initialPackages, uint256 nonce) view returns (address)",
  ]);
  const pkgs = [{ moduleType: 2n, module, moduleData: encodeAbiParameters([{ type: "bytes" }, { type: "uint16" }, { type: "address" }], [keysC.metaAddress, 100, "0x0000000000000000000000000000000000000000"]), internalData: "0x" as Hex }];
  const kernelAcct = (await pub.readContract({ address: factory, abi: factoryAbi, functionName: "getECDSAAddress", args: [ownerC, pkgs, 0n] })) as Address;
  assert.equal(await pub.getCode({ address: kernelAcct }), undefined);
  log(`C  Kernel v4 account ${kernelAcct} (counterfactual, owner key fresh), EntryPoint v0.8 ${ep}, paymaster ${pm}`);

  // Payments arrive before the account exists: 3 one-time addresses (7702 path) + 1 permit-only.
  const fromBlockC = await pub.getBlockNumber();
  for (const amt of [70n, 20n, 10n]) await pay(keysC.metaAddress, amt * 10n ** 6n, "0");
  const permitPay = deriveStealthAddress(keysC.metaAddress);
  await pub.waitForTransactionReceipt({ hash: await sponsor.writeContract({ address: usdc, abi: erc20, functionName: "mint", args: [permitPay.stealthAddress, 50n * 10n ** 6n] }) });
  await pub.waitForTransactionReceipt({
    hash: await payer.writeContract({ address: ANNOUNCER, abi: announcerAbi, functionName: "announce", args: [1n, permitPay.stealthAddress, permitPay.ephemeralPublicKey, ("0x" + permitPay.viewTag.toString(16).padStart(2, "0")) as Hex] }),
  });
  const foundC = await scan(pub, keysC, { fromBlock: fromBlockC });
  assert.equal(foundC.length, 4);
  const permitFound = foundC.find((f) => f.stealthAddress === permitPay.stealthAddress)!;
  const sweepFound = foundC.filter((f) => f !== permitFound);
  const { items: itemsC, authorizationList: authsC } = await signItems({
    client: pub, chainId, sweepImpl, found: sweepFound, destinations: sweepFound.map(() => kernelAcct), tokens, eth: false,
  });
  const latest = await pub.getBlock();
  const permitDeadline = latest.timestamp + 3600n;
  const permitSig = await privateKeyToAccount(permitFound.stealthKey).signTypedData({
    domain: { name: "USD Coin", version: "1", chainId, verifyingContract: usdc },
    types: { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Permit",
    message: { owner: permitFound.stealthAddress, spender: module, value: 50n * 10n ** 6n, nonce: 0n, deadline: permitDeadline },
  });
  const { parseSignature } = await import("viem");
  const ps = parseSignature(permitSig);
  const permitItem: PermitItem = { stealth: permitFound.stealthAddress, token: usdc, value: 50n * 10n ** 6n, deadline: permitDeadline, v: Number(ps.v ?? BigInt(27 + (ps.yParity ?? 0))), r: ps.r, s: ps.s };

  const pmFee = 500_000n; // 0.5 USDC back to the paymaster, in the same UserOp
  const initCode = (await import("viem")).concat([factory, encodeFunctionDataLocal(factoryAbi, "deployECDSA", [ownerC, pkgs, 0n])]);
  const callData = sweepCallData({ account: kernelAcct, module, items: itemsC, permits: [permitItem], paymaster: pm, feeToken: usdc, paymasterFee: pmFee });
  const base = latest.baseFeePerGas ?? 1_000_000_000n;
  const op = await buildUserOp({ client: pub, entryPoint: ep, sender: kernelAcct, ownerKey: ownerCKey, callData, initCode, paymaster: pm, maxFeePerGas: base * 2n + 1_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
  const dep0 = (await pub.readContract({ address: ep, abi: entryPointAbi, functionName: "balanceOf", args: [pm] })) as bigint;
  // Local bundler: handleOps in a type-4 tx that also carries the one-time 7702 authorizations.
  const hC = await sponsor.sendTransaction({ to: ep, data: handleOpsData([op], sponsorAddr), authorizationList: authsC, gas: 3_000_000n });
  const rC = await pub.waitForTransactionReceipt({ hash: hC });
  assert.equal(rC.status, "success");
  const opEvent = parseAbiItem("event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)");
  const { decodeEventLog } = await import("viem");
  const evs = rC.logs.flatMap((l) => { try { return [decodeEventLog({ abi: [opEvent], data: l.data, topics: l.topics })]; } catch { return []; } });
  assert.equal(evs.length, 1);
  assert.equal((evs[0]!.args as { success: boolean }).success, true);
  assert.ok((await pub.getCode({ address: kernelAcct }))!.length > 2);
  assert.equal(await bal(kernelAcct), 150n * 10n ** 6n - pmFee);
  assert.equal(await pub.getBalance({ address: kernelAcct }), 0n);
  const dep1 = (await pub.readContract({ address: ep, abi: entryPointAbi, functionName: "balanceOf", args: [pm] })) as bigint;
  assert.ok(dep1 < dep0);
  log(
    `C  ONE handleOps tx: deployed Kernel, swept 3 one-time addresses (3 authorizations) + 1 permit, paid paymaster ${formatUnits(pmFee, 6)} USDC in-band | ` +
      `gas ${rC.gasUsed} | account got ${formatUnits(await bal(kernelAcct), 6)} USDC, holds 0 ETH | paymaster deposit -${formatEther(dep0 - dep1)} ETH`,
  );
  const syncAbi = parseAbi(["function syncRegistry(address)"]);
  await pub.waitForTransactionReceipt({ hash: await sponsor.writeContract({ address: module, abi: syncAbi, functionName: "syncRegistry", args: [kernelAcct] }) });
  const regC = await pub.readContract({ address: REGISTRY, abi: registryAbi, functionName: "stealthMetaAddressOf", args: [kernelAcct, 1n] });
  assert.equal(regC.toLowerCase(), keysC.metaAddress.toLowerCase());
  log(`C  syncRegistry: Kernel's meta-address now in ERC-6538 (Kernel runs onInstall before the executor is live)`);

  // ---------- D. Sink: sweep to a shielded pool, one commitment per payment, account never named ----------
  const poolArt = art("MockShieldedPool.sol", "MockShieldedPool");
  const pool = await deploy(poolArt);
  const sink = await deploy(art("ShieldedPoolSink.sol", "ShieldedPoolSink"), [pool]);
  const batcher = await deploy(art("StealthSinkBatcher.sol", "StealthSinkBatcher"), [sweepImpl]);
  const fromBlockD = await pub.getBlockNumber();
  for (const amt of [12n, 34n, 56n]) await pay(regMeta, amt * 10n ** 6n, "0"); // to the same user as part A
  const foundD = await scan(pub, keysA, { fromBlock: fromBlockD });
  assert.equal(foundD.length, 3);
  const { keccak256 } = await import("viem");
  const secrets = foundD.map(() => generatePrivateKey());
  const commits = secrets.map((x) => keccak256(encodeAbiParameters([{ type: "bytes32" }], [x])));
  const planD = await buildBatchSweep({
    client: pub, chainId, sweepImpl, found: foundD, tokens, eth: false,
    target: { kind: "sink", batcher, sink, salts: commits, settleTokens: tokens },
    stealthFee: { token: usdc, amountPerItem: 200_000n, recipient: sponsorAddr },
  });
  const mainUsdcD = await bal(mainAddr);
  const hD = await sponsor.sendTransaction({ to: planD.to, data: planD.data, authorizationList: planD.authorizationList });
  const rD = await pub.waitForTransactionReceipt({ hash: hD });
  assert.equal(rD.status, "success");
  const notesAbi = parseAbi(["function notes(bytes32,address) view returns (uint256)", "function withdraw(bytes32,address,address)"]);
  for (let i = 0; i < 3; i++) {
    const n = await pub.readContract({ address: pool, abi: notesAbi, functionName: "notes", args: [commits[i]!, usdc] });
    assert.ok(n > 0n);
  }
  const txD = await pub.getTransaction({ hash: hD });
  const needle = mainAddr.slice(2).toLowerCase();
  assert.ok(!txD.input.toLowerCase().includes(needle), "main address not in calldata");
  assert.ok(!rD.logs.some((l) => (l.data + l.topics.join("")).toLowerCase().includes(needle)), "main address not in logs");
  assert.equal(await bal(mainAddr), mainUsdcD);
  log(`D  ONE sponsor tx swept 3 one-time addresses into the pool under 3 separate commitments | gas ${rD.gasUsed} | main address appears in neither calldata nor logs`);
  await pub.waitForTransactionReceipt({ hash: await sponsor.writeContract({ address: pool, abi: notesAbi, functionName: "withdraw", args: [secrets[1]!, usdc, mainAddr] }) });
  assert.equal(await bal(mainAddr), mainUsdcD + 34n * 10n ** 6n - 200_000n);
  log(`D  later, separate tx: one note withdrawn to main (mock pool, NOT private: a real pool proves membership in zero knowledge)`);

  log("E2E OK");
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => anvil.kill());
