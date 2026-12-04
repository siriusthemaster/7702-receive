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
  parseAbi,
  parseEther,
  type Address,
  type Hex,
} from "viem";
import { foundry } from "viem/chains";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { deriveStealthAddress, generateStealthKeys, type StealthKeys } from "../src/stealth.js";
import {
  ANNOUNCER,
  REGISTRY,
  autoSweepOnce,
  buildBatchSweep,
  delegateAbi,
  isDelegatedTo,
  quoteFee,
  scan,
  type Found,
  type SweepPlan,
} from "../src/receive.js";

const OUT = new URL("../../contracts/out/", import.meta.url);
const art = (file: string, name: string) => {
  const j = JSON.parse(readFileSync(new URL(`${file}/${name}.json`, OUT), "utf8"));
  return { abi: j.abi, bytecode: j.bytecode.object as Hex, deployed: j.deployedBytecode.object as Hex };
};

const PORT = 8600 + Math.floor(Math.random() * 300);
const RPC = `http://127.0.0.1:${PORT}`;
// anvil's public dev account 0, used only as deployer + sponsor on this throwaway chain
const SPONSOR_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;

const anvil = spawn(process.env.ANVIL ?? "anvil", ["--hardfork", "prague", "--port", String(PORT), "--silent"], {
  stdio: "ignore",
});
const log = (...a: unknown[]) => console.log(...a);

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

  const drainImpl = await deploy(art("StealthDrain7702.sol", "StealthDrain7702"));
  const delegateImpl = await deploy(art("PrivateReceive7702.sol", "PrivateReceive7702"), [drainImpl, REGISTRY]);
  const module = await deploy(art("PrivateReceiveModule.sol", "PrivateReceiveModule"), [drainImpl, REGISTRY]);
  const tokenArt = art("MockERC20Permit.sol", "MockERC20Permit");
  const usdc = await deploy(tokenArt, ["USD Coin", "USDC"]);
  log(`chain ${chainId} | drainImpl ${drainImpl} | delegate ${delegateImpl} | module ${module} | USDC ${usdc}`);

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
    buildBatchSweep({ client: pub, chainId, drainImpl, target: { kind: "7702", account: mainAddr }, found, tokens, eth: true, fee: { token: usdc, amount: fee } });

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
  const { encodeAbiParameters } = await import("viem");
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
    buildBatchSweep({ client: pub, chainId, drainImpl, target: { kind: "module", module, account: acct }, found: foundB, tokens, eth: false, fee: { token: usdc, amount: fee } });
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
  const planRogue = await buildBatchSweep({ client: pub, chainId, drainImpl, target: { kind: "module", module, account: acct }, found: foundB2, tokens, eth: false, fee: { token: usdc, amount: 1n } });
  await assert.rejects(
    rogue.sendTransaction({ to: planRogue.to, data: planRogue.data, authorizationList: planRogue.authorizationList, gas: 500_000n }).then((hash) =>
      pub.waitForTransactionReceipt({ hash }).then((r) => {
        if (r.status !== "success") throw new Error("reverted");
      }),
    ),
  );
  log(`B  rogue sponsor asking for a fee: reverted, account policy names one sponsor (reason covered in forge test_sponsorAllowlist)`);

  log("E2E OK");
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => anvil.kill());
