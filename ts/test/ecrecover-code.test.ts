import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { after, before, test } from "node:test";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseEther,
  type Hex,
} from "viem";
import { foundry } from "viem/chains";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { concat, toHex } from "viem";

/**
 * Behavioral probe in viem, matching contracts/test/probe/EcrecoverCodeCheck.t.sol.
 * Local anvil (Prague) only. Starts on 127.0.0.1:8546. No mainnet keys.
 */

const RPC = "http://127.0.0.1:8546";
const ARTIFACT = new URL("../../contracts/out/StealthSweep7702.sol/StealthSweep7702.json", import.meta.url);

const sweepAbi = [
  {
    type: "function",
    name: "sweep",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "s",
        type: "tuple",
        components: [
          { name: "to", type: "address" },
          { name: "tokens", type: "address[]" },
          { name: "sweepEth", type: "bool" },
          { name: "feeToken", type: "address" },
          { name: "fee", type: "uint256" },
          { name: "feeRecipient", type: "address" },
          { name: "nonce", type: "uint256" },
          { name: "deadline", type: "uint256" },
        ],
      },
      { name: "sig", type: "bytes" },
    ],
    outputs: [],
  },
] as const;

function proxyCode(impl: Hex): Hex {
  return concat(["0x363d3d373d3d3d363d73" as Hex, impl, "0x5af43d82803e903d91602b57fd5bf3" as Hex]);
}
function delegationCode(impl: Hex): Hex {
  return concat(["0xef0100" as Hex, impl]);
}

async function rpc(method: string, params: unknown[]) {
  const r = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

async function waitForRpc(ms = 15_000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      await rpc("eth_chainId", []);
      return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("anvil did not start");
}

let anvil: ChildProcess | undefined;
let skip = !existsSync(new URL(ARTIFACT));

before(async () => {
  if (skip) return;
  anvil = spawn("anvil", ["--port", "8546", "--hardfork", "prague", "--silent"], { stdio: "ignore" });
  try {
    await waitForRpc();
  } catch {
    anvil.kill();
    anvil = undefined;
    skip = true;
    console.log("skipping viem probe: anvil not available");
  }
});

after(() => {
  anvil?.kill();
});

test("StealthSweep7702: 7702-delegated signer is accepted; proxy code and a broken signature are rejected", async (t) => {
  if (skip || !anvil) {
    t.skip("no Foundry artifact or anvil");
    return;
  }
  const artifact = JSON.parse(await readFile(ARTIFACT, "utf8")) as { abi: never; bytecode: { object: Hex } };
  const wallet = createWalletClient({
    chain: foundry,
    transport: http(RPC),
    account: privateKeyToAccount(generatePrivateKey()),
  });
  await rpc("anvil_setBalance", [wallet.account.address, toHex(parseEther("10"))]);
  const hash = await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, chain: foundry });
  const publicClient = createPublicClient({ chain: foundry, transport: http(RPC) });
  const rec = await publicClient.waitForTransactionReceipt({ hash });
  const impl = rec.contractAddress!;

  const account = privateKeyToAccount(generatePrivateKey());
  const stealth = account.address;
  await rpc("anvil_setCode", [stealth, delegationCode(impl)]);

  const dest = "0x3333333333333333333333333333333333333333" as Hex;
  const zero = "0x0000000000000000000000000000000000000000" as Hex;
  const message = {
    to: dest,
    tokens: [] as Hex[],
    sweepEth: false,
    feeToken: zero,
    fee: 0n,
    feeRecipient: zero,
    nonce: 0n,
    deadline: 2n ** 40n,
  };
  const domain = { name: "EphemeralStealthSweep", version: "1", chainId: 31337, verifyingContract: stealth } as const;
  const types = {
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
  const sig = (await account.signTypedData({ domain, types, primaryType: "Sweep", message })) as Hex;
  const broken = (`0x${(BigInt(sig) ^ (1n << 80n)).toString(16).padStart(130, "0")}`) as Hex;
  const caller = "0x1111111111111111111111111111111111111111" as Hex;

  // Happy path: 7702 designator at the signer.
  await publicClient.simulateContract({ address: stealth, abi: sweepAbi, functionName: "sweep", args: [message, sig], account: caller });

  // eth_call with a state override: signer code is an EIP-1167 proxy (other code, not a 7702 designator).
  // A raw 0x00 STOP at this address would just halt the call without running _checkSig, so it is not a useful probe here.
  await assert.rejects(
    publicClient.simulateContract({
      address: stealth,
      abi: sweepAbi,
      functionName: "sweep",
      args: [message, sig],
      account: caller,
      stateOverride: [{ address: stealth, code: proxyCode(impl) }],
    }),
  );

  // Same rejection after anvil_setCode, then restore the designator for the broken-signature control.
  await rpc("anvil_setCode", [stealth, proxyCode(impl)]);
  await assert.rejects(publicClient.simulateContract({ address: stealth, abi: sweepAbi, functionName: "sweep", args: [message, sig], account: caller }));
  await rpc("anvil_setCode", [stealth, delegationCode(impl)]);

  // Broken signature, still delegated.
  await assert.rejects(publicClient.simulateContract({ address: stealth, abi: sweepAbi, functionName: "sweep", args: [message, broken], account: caller }));
});
