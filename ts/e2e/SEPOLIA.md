# Live Sepolia run (chain 11155111)

Script: `ts/e2e/sepolia.ts` (resumable, state in `sepolia-state.json`, logs `sepolia-run-*.log`). Test ETH only. Not audited.

Run 1 stopped on a stale RPC read, run 2 hit `AA95 out of gas` in `handleOps` (userOp gas limits above tx gas; one-time delegations still applied), run 3 sent an empty authorization list (viem rejects it). Run 4 completed. All contract deploys and the 7702 setup are from run 1.

## Deployed

| Contract | Address |
| --- | --- |
| StealthSweep7702 | [0xa12439368cec6f3cada6836f51bc3d44aebac041](https://sepolia.etherscan.io/address/0xa12439368cec6f3cada6836f51bc3d44aebac041) |
| PrivateReceive7702 | [0x61ac292db5050e198751bb7fc260c91df8fdc7cf](https://sepolia.etherscan.io/address/0x61ac292db5050e198751bb7fc260c91df8fdc7cf) |
| PrivateReceiveModule | [0xda848cc6524fdbfacdc94ef368915b735b742717](https://sepolia.etherscan.io/address/0xda848cc6524fdbfacdc94ef368915b735b742717) |
| TestUSD (MockERC20Permit) | [0x8091feebc7bde64d7328ec2df3271401cb9ea9ae](https://sepolia.etherscan.io/address/0x8091feebc7bde64d7328ec2df3271401cb9ea9ae) |
| SweepPaymaster | [0x3e6333588b2972cbed0e70785dff21e6c62cc896](https://sepolia.etherscan.io/address/0x3e6333588b2972cbed0e70785dff21e6c62cc896) |
| KernelUUPS | [0xb58cb29732f048ea37292e846096de0e35136398](https://sepolia.etherscan.io/address/0xb58cb29732f048ea37292e846096de0e35136398) |
| KernelImmutableECDSA | [0x352aaf4ef321557daffee0ba75ce7b357f81c359](https://sepolia.etherscan.io/address/0x352aaf4ef321557daffee0ba75ce7b357f81c359) |
| KernelFactory | [0x3f87d6e5766685ef5a5111e82177ca3a3e5f963f](https://sepolia.etherscan.io/address/0x3f87d6e5766685ef5a5111e82177ca3a3e5f963f) |
| StealthSinkBatcher | [0x542df73805717df64d9f3cfd6e6b1e7d8be5e800](https://sepolia.etherscan.io/address/0x542df73805717df64d9f3cfd6e6b1e7d8be5e800) |
| PrivacyPoolsSink | [0xc7de5dcf2a097a71897bbe34a8938ef8d04f77cd](https://sepolia.etherscan.io/address/0xc7de5dcf2a097a71897bbe34a8938ef8d04f77cd) |

Canonical, reused: ERC-6538 registry `0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538`, ERC-5564 announcer `0x55649E01B5Df198D18D95b5cc5051630cfD45564`, EntryPoint v0.8 `0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108`, 0xbow Privacy Pools Entrypoint `0x34A2068192b1297f2a7f85D7D8CdE66F8F0921cB`.

## Transactions

| Step | Gas | Tx |
| --- | --- | --- |
| deploy StealthSweep7702 | 6,908,239 | [0x764895ad...](https://sepolia.etherscan.io/tx/0x764895ad182a3ad76b0d4611d4dfad845e19c790008187ae37196bb58c79c23e) |
| deploy PrivateReceive7702 | 9,629,371 | [0xda9d56ee...](https://sepolia.etherscan.io/tx/0xda9d56ee158df482766fb65f5465cb62ff6b839a13f16d17d2bbe496b9cf1a9b) |
| deploy PrivateReceiveModule | 13,215,260 | [0x02299458...](https://sepolia.etherscan.io/tx/0x0229945817ed4308be680031aaf9d5dfddcdc8c6620209c89eea9c7a2f13bf5d) |
| deploy TestUSD (MockERC20Permit) | 5,778,136 | [0x61297d79...](https://sepolia.etherscan.io/tx/0x61297d793c93066ca8fb876d7af1ab4727ccd1da9f222cc468224c915fe7837e) |
| deploy SweepPaymaster | 7,001,360 | [0xef9bc6b0...](https://sepolia.etherscan.io/tx/0xef9bc6b0c60687a98bfd01e03bf2039bd7b8014a4fabc607de71413a0f0ecf75) |
| deploy KernelUUPS | 36,691,273 | [0xf80cc9dd...](https://sepolia.etherscan.io/tx/0xf80cc9dd028f1a24722e56ccb91de130450fbc3c88ee1ef3eca5fdc41e29cb92) |
| deploy KernelImmutableECDSA | 37,093,324 | [0x554bc66e...](https://sepolia.etherscan.io/tx/0x554bc66e0502217eb37bea20453df075acfcc07d41437857d19b69c7971f06ab) |
| deploy KernelFactory | 4,150,438 | [0x3fd852c1...](https://sepolia.etherscan.io/tx/0x3fd852c123d1d479d15db9532244b5b6d287eb641d10b715e93529dfd646353e) |
| deploy StealthSinkBatcher | 5,190,300 | [0xd72b9b88...](https://sepolia.etherscan.io/tx/0xd72b9b8890bd42dfbbd011d3403cd2b8232115aeabfba2473fcf563b99681030) |
| deploy PrivacyPoolsSink | 8,241,391 | [0x6e309a7a...](https://sepolia.etherscan.io/tx/0x6e309a7a3e38a2241ed725d4b4ccf5d4e1b2544b174c7ec60463c61a9a2de508) |
| paymaster EntryPoint deposit 0.0015 ETH | 146,257 | [0x060d8bfa...](https://sepolia.etherscan.io/tx/0x060d8bfaa9cd8c9ae23a09c10c13d1f2e0abe27b4988936d99411ad0674da27b) |
| fund 7702 wallet 0.002 ETH | 204,600 | [0xd41f8794...](https://sepolia.etherscan.io/tx/0xd41f87942217c8b74a9b82e7aa3caa8387296a5a78537d92e066386ca61c560d) |
| 7702: wallet self-delegates to PrivateReceive7702 + setup(meta) -> ERC-6538 | 618,664 | [0x355a0be6...](https://sepolia.etherscan.io/tx/0x355a0be65463c32de39751f2a5f0dc4bdecc7e9d04e01f5b75cce46ec3b5d15f) |
| A1: mint 100 tUSD to one-time address | 238,271 | [0x12681ae4...](https://sepolia.etherscan.io/tx/0x12681ae454d5dfd626ae2ddacb1f3f77a9e82caae6b65312821553d1fe3c5c51) |
| A1: send 0.0005 ETH to one-time address | 204,600 | [0xb343cc64...](https://sepolia.etherscan.io/tx/0xb343cc64e546e0457b15b98aadc8106bf24fc98156b88ebf17c25099b9e6a22f) |
| A1: ERC-5564 announce | 33,688 | [0x53724acc...](https://sepolia.etherscan.io/tx/0x53724acc0770910ae9094803ed861ba2415d275d973dbca1eee1c47446f2affb) |
| A2: mint 40 tUSD to one-time address | 140,351 | [0xc091909d...](https://sepolia.etherscan.io/tx/0xc091909dc288f52485ef301f1a2e4c56369629c50b3d77494dea8fe31e213f85) |
| A2: send 0.0005 ETH to one-time address | 204,600 | [0x352094a5...](https://sepolia.etherscan.io/tx/0x352094a56ac11735c13e0f039fba81bfb598ea71f8971d083aed8a091c72ca4c) |
| A2: ERC-5564 announce | 33,688 | [0x96b26863...](https://sepolia.etherscan.io/tx/0x96b26863021ea7db38d3b38d689f5edf69fd343c4ee48fbfeb0ea2077c93d551) |
| A sweep: sponsor batchSweep of 2 one-time addresses into the 7702 wallet | 648,151 | [0x8793124e...](https://sepolia.etherscan.io/tx/0x8793124ee479d5531712dab925c80c2ba9eee31a52ee23b0749fb742775531ae) |
| C1: mint 70 tUSD to one-time address | 140,363 | [0x4ef3b5d1...](https://sepolia.etherscan.io/tx/0x4ef3b5d19b452dad41178ddf73fe600555cd68a4bce5aec07dfd26546386a861) |
| C1: ERC-5564 announce | 33,688 | [0x0e88af81...](https://sepolia.etherscan.io/tx/0x0e88af8164a69aec11476c0c3f8adaf8762df590dd736546642b425e211a145b) |
| C2: mint 20 tUSD to one-time address | 140,351 | [0x22cc397c...](https://sepolia.etherscan.io/tx/0x22cc397c23e236ed384016c7f51968e5d1e65da834aa95c58f1b8528ad122f01) |
| C2: ERC-5564 announce | 33,688 | [0x206b8d08...](https://sepolia.etherscan.io/tx/0x206b8d08a2441a26f8e14d971e42b342d0cfc234461c102fe667e773b608339b) |
| C3 (permit item): mint 50 tUSD to one-time address | 140,363 | [0x31635770...](https://sepolia.etherscan.io/tx/0x316357704c7326ff8aad3cd14515051c9bb327ce2089b76c7e93a2cd4d656505) |
| C3 (permit item): ERC-5564 announce | 33,688 | [0x4992e0d3...](https://sepolia.etherscan.io/tx/0x4992e0d3c23b46e8f24d085e20deab3a2992e43565c29b3e415f4ce6d45a0dd0) |
| C handleOps (EntryPoint v0.8): deploy Kernel + sweep 2 via 7702 + 1 permit + pay paymaster in-band | 728,789 | [0x86cfd304...](https://sepolia.etherscan.io/tx/0x86cfd30476c901b9c78c3101d9deb7390c23a87e1ccfa1613ca5c9bda930d796) |
| C handleOps (EntryPoint v0.8): deploy Kernel + sweep 2 via 7702 + 1 permit + pay paymaster in-band | 2,190,260 | [0x350cc469...](https://sepolia.etherscan.io/tx/0x350cc469239cfc5d22cd605eef58d42705b960be20651f82551061832273b126) |
| C syncRegistry(kernel) -> ERC-6538 | 490,898 | [0x78cb104a...](https://sepolia.etherscan.io/tx/0x78cb104a60f69ae523d7df55afb402a83407e6cf31c75db086169589517e7ae3) |
| E1: send 0.0012 ETH to one-time address | 204,600 | [0x84d31a37...](https://sepolia.etherscan.io/tx/0x84d31a37399ad6ce99765cde6d2c4adcb7fef520a4dd9d523b8a009729e5cc94) |
| E1: ERC-5564 announce | 33,688 | [0x312e8a6b...](https://sepolia.etherscan.io/tx/0x312e8a6b26f425d06933ef5e095d4f14873a284d12f78f05a1790dfb9b9718ea) |
| E sweepToSink: one-time address -> PrivacyPoolsSink clone -> Privacy Pools ETH pool deposit | 1,364,939 | [0x901eec9b...](https://sepolia.etherscan.io/tx/0x901eec9bea2b7e320d7ef5da7c29296b822cc21e18e8fe1cab01d15cef27b47a) |
| (failed attempt) C handleOps, AA95 out of gas | 728,789 | [0x86cfd304...](https://sepolia.etherscan.io/tx/0x86cfd30476c901b9c78c3101d9deb7390c23a87e1ccfa1613ca5c9bda930d796) |

Gas on Sepolia is much higher than on anvil for account creation and state writes (a plain ETH send to a fresh address used 204,600 gas, `handleOps` with Kernel deploy 2.19M against 707k on anvil), at a price of about 20 wei.

## Not covered

- ERC-7562 trace check: public RPC has no `debug_traceTransaction`, so the offline checker was not run on this tx. (The later gasless-run ops were replayed; see "ERC-7562 replay" below.)
- Privacy Pools withdrawal: needs a real ZK proof and an ASP-approved root. Only the deposit was run. Note secrets are in the secrets dir, not here.
- `sepolia-state.json` holds public data only. Keys are in `/home/box/.secrets/sepolia-7702-keys.json` (mode 600).

## Gasless exit run (`ts/e2e/exit4337.ts`): completed 5 Dec 2026

Script: `ts/e2e/exit4337.ts` (resumable, state in `exit4337-sepolia-state.json`, logs `exit4337-sepolia-run-*.log`).
Demo deployer [0xDAD6bDc890953058b5B58838eeE1C81ecC25Fd0e](https://sepolia.etherscan.io/address/0xDAD6bDc890953058b5B58838eeE1C81ecC25Fd0e), funded from a faucet with 0.0525 ETH.
Hard budget 0.012 ETH. Actual spend 0.003297823869436403 ETH. Keys in git-ignored `ts/e2e/.demo-keys.json` (mode 600). Test ETH only. Not audited.
RPC: `https://ethereum-sepolia-rpc.publicnode.com`. `~/.secrets/sepolia.env` was not used.

Run 1 (19:35-19:38 Europe/Bratislava, UTC+1) deployed the contracts, paid and announced the three stealth payments, then reverted on the first `handleOps` (A): `AA23`, `TransferFailed` on TestUSD, because `validateUserOp` ran out of gas during `approve` (verification limit was 120k, the approve alone exceeded 108k on Sepolia). The type-4 authorization still applied, so stealth A stayed delegated to StealthSweepAccount with 100 tUSD untouched. Verification / call / paymaster gas limits were then raised (`SEPOLIA_GAS`) and already-delegated senders skip a new authorization (viem rejects an empty list).

Run 2 (19:40-19:41 Europe/Bratislava, UTC+1) resumed and completed: A (already delegated), B (scheme 1, type-4), C (scheme 3 ETH, self-paid prefund, into the real 0xbow ETH pool). All three UserOperations succeeded. Paymaster (signer mode): 2 ops, 0 failed, 0.2 tUSD fees collected, no bad debt.

### Deployed (this run)

| Contract | Address |
| --- | --- |
| StealthSweepAccount | [0x1c31b8d76114f196be3c1cb76ebdbcc1cb9f701d](https://sepolia.etherscan.io/address/0x1c31b8d76114f196be3c1cb76ebdbcc1cb9f701d) |
| SweepPaymaster (hardened, signer mode) | [0x6bc0c098a27563c550c3fcfb47a8f38041a92b97](https://sepolia.etherscan.io/address/0x6bc0c098a27563c550c3fcfb47a8f38041a92b97) |

Reused from the earlier run: TestUSD `0x8091feebc7bde64d7328ec2df3271401cb9ea9ae`, PrivacyPoolsSink `0xc7de5dcf2a097a71897bbe34a8938ef8d04f77cd`, EntryPoint v0.8 `0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108`, 0xbow Privacy Pools Entrypoint `0x34A2068192b1297f2a7f85D7D8CdE66F8F0921cB`, ETH pool `0x644d5A2554d36e27509254F32ccfeBe8cd58861f`.

### Transactions

| Step | Gas | Tx |
| --- | --- | --- |
| deploy StealthSweepAccount | 5,292,341 | [0xba592a02...](https://sepolia.etherscan.io/tx/0xba592a02485b0257151be8ffc3b6fbeb18039939954300a668372b6188921bc5) |
| deploy SweepPaymaster (signer mode) | 15,130,951 | [0x8112538b...](https://sepolia.etherscan.io/tx/0x8112538b5f488ab8ed4b67e667e9997d178e51c12b8077dc19c08a9abc237caa) |
| paymaster EntryPoint deposit 0.002 ETH | 146,521 | [0x74b50532...](https://sepolia.etherscan.io/tx/0x74b5053249f1f74dfb4727f474aee68ce5abc800168604cbacc0bd2f5c0ca621) |
| A: mint 100 tUSD to scheme 3 one-time address | 140,351 | [0x1e1b771e...](https://sepolia.etherscan.io/tx/0x1e1b771e32c09998b89799f4689fe3a4082a1c0308f8b795caab1bf34720c0e9) |
| A: ERC-5564 announce, schemeId 3 | 105,368 | [0x313791e4...](https://sepolia.etherscan.io/tx/0x313791e44f170aeb422ced23bd02dbfe4bbe2411e4e4ec95d93005ae1312a6bd) |
| B: mint 40 tUSD to scheme 1 one-time address | 140,351 | [0x9860be42...](https://sepolia.etherscan.io/tx/0x9860be423e88e466c905f7f200fce52dcc0caea8422ac655fb7ff1656d8788b2) |
| B: ERC-5564 announce, schemeId 1 | 35,736 | [0x25ba181e...](https://sepolia.etherscan.io/tx/0x25ba181e20bb6de79017c81eb6bc31a2da1b600e180be7c3c0421e1fad58bc2a) |
| C: send 0.0013 ETH to scheme 3 one-time address | 204,600 | [0x32e508c0...](https://sepolia.etherscan.io/tx/0x32e508c062af566ecc0363d3c06f17165a435dcfceebb1e00337958e87edce86) |
| C: ERC-5564 announce, schemeId 3 | 105,368 | [0x805a696d...](https://sepolia.etherscan.io/tx/0x805a696df7942c3d96e44632c13edc29026bf80796200a3216c01c27f80a866a) |
| (failed) A handleOps, AA23 OOG in approve (120k verification) | 389,092 | [0xc29c05c1...](https://sepolia.etherscan.io/tx/0xc29c05c1f74d87d710c7177b9d0c856ccb13fb85728f672ac2f4ddfbacbfc856) |
| A handleOps: scheme 3 token exit via paymaster to a fresh address (already delegated) | 565,845 | [0xf0f6d3df...](https://sepolia.etherscan.io/tx/0xf0f6d3df4fa49f9209bd2baefe04dd50ae5ef6d11df0b9885e7163fad60df606) |
| B handleOps: scheme 1 token exit via signer-mode paymaster to a fresh address | 602,723 | [0xd157e585...](https://sepolia.etherscan.io/tx/0xd157e5854a131e5eb5fde5720d15e305569dc24bec316c8676d4d64574ca5c75) |
| C handleOps: scheme 3 ETH self-paid exit into PrivacyPoolsSink / 0xbow ETH pool | 1,497,293 | [0x0501594b...](https://sepolia.etherscan.io/tx/0x0501594b0e4e69848db78496262de3a2e5d72e27b206df8535552133d9fd451e) |

On-chain outcomes, re-read after the run:

- Fresh dest A [0xd7e473F19a3CC24F41cF906E72E7392fDBb1185b](https://sepolia.etherscan.io/address/0xd7e473F19a3CC24F41cF906E72E7392fDBb1185b) holds 99.9 tUSD (100 minus the 0.1 tUSD paymaster fee). Stealth A holds 0 tUSD and 0 ETH.
- Fresh dest B [0x76A58CD698E4c9bB141c1b9206eb4147485E1764](https://sepolia.etherscan.io/address/0x76A58CD698E4c9bB141c1b9206eb4147485E1764) holds 39.9 tUSD. Stealth B holds 0.
- Privacy Pools deposit: 0.0012843341675703 ETH (after the 1% vetting fee) from clone [0x92884008855eCc4e250F7a2e8B1b9c39C8E13aF3](https://sepolia.etherscan.io/address/0x92884008855eCc4e250F7a2e8B1b9c39C8E13aF3). The commitment matched the wallet's (nullifier, secret). Stealth C holds 0 ETH; the clone holds 0.
- No ETH was ever sent to the token-only stealth addresses A and B.

### Gas per sweep (successful `handleOps` tx)

| Flow | Sepolia gas | Anvil (same script) |
| --- | --- | --- |
| Scheme 3 token, paymaster, already delegated | 565,845 | 223k |
| Scheme 1 token, signer-mode paymaster, with 7702 authorization | 602,723 | 231k |
| Scheme 3 ETH, self-paid, into the real Privacy Pools ETH pool | 1,497,293 | 161k (fresh address, no pool) |

### Not covered in this run (both done later, see below)

- ERC-7562 trace check: the public RPC has no `debug_traceTransaction`. See "ERC-7562 replay" below.
- Privacy Pools withdrawal. See "Privacy Pools withdrawal of the step-C deposit" below.

```
NETWORK=sepolia CONFIRM_NETWORK=11155111 SEPOLIA_RPC_URL=... npm run e2e:exit:sepolia
```

## ERC-7562 replay of ops A, B, C (5 Dec 2026)

Validator: the [eth-infinitism reference bundler](https://github.com/eth-infinitism/bundler) (master `aae7714`,
account-abstraction submodule pinned at `cc3893b` = EntryPoint v0.8) in **safe mode** (no `--unsafe`), with geth
1.17.11's native `erc7562Tracer` and the bundler's `ERC7562Parser`. How (`ts/e2e/erc7562/replay-geth.ts`):

1. anvil forks Sepolia at the block before each `handleOps` and a `prestateTracer` snapshot of the original
   `handleOps` (with its EIP-7702 authorization) plus the bundler's own stake lookups is taken;
2. that snapshot becomes the alloc of a geth `--dev` genesis with chainId 11155111 and the fork block's timestamp
   (so the paymaster's 15-minute `validUntil` is judged as at submission);
3. the exact original signed UserOperation goes to the bundler with `eth_sendUserOperation`.

Every violation the parser finds is listed (local diagnostic patch, see `ts/e2e/erc7562/README.md`).
Results: `ts/e2e/erc7562/replay-geth-results*.json`.

### Contracts as deployed on Sepolia

| Rule group | A (scheme 3, token, paymaster) | B (scheme 1, token, signer-mode paymaster) | C (scheme 3, ETH, self-paid, PP sink) |
| --- | --- | --- | --- |
| Opcode rules (OP-011 banned opcodes, OP-012 GAS, OP-020 OOG, OP-031 CREATE, OP-041/042 EXTCODE, OP-052..062 calls/EntryPoint) | pass | pass | pass |
| Account storage (STO-010/021) | **FAIL**: the account wrote `allowance[sender][paymaster]` in TestUSD during validation | **FAIL**: same | pass |
| Paymaster storage while unstaked (STO-010/031/033) | **FAIL**: reads its own `strikes[sender]` and `TestUSD.balanceOf(sender)` | **FAIL**: same | n/a |
| Paymaster stake / reputation (EREP-050: unstaked paymaster returned a context) | **FAIL** (paymaster unstaked on Sepolia) | **FAIL** | n/a |
| Verdict | rejected (`-32502`) | rejected (`-32502`) | **accepted** |

Same replay with the paymaster marked as staked in the genesis (`STAKE_PM=1`): A and B are still rejected,
only on the account write (STO-010). So the account rule was a real contract bug; the paymaster findings
are a deployment requirement (stake).

Why the account rule fails: `allowance[owner][spender]` lives at `keccak(spender . keccak(owner . slot))`.
ERC-7562 only treats `keccak(sender . x) + n` as sender-associated, so the outer slot belongs to the
paymaster, not the sender. The offline checker in `ts/src/erc7562.ts` accepted nested mappings and missed it.
That is fixed now, with a regression test.

### Fix and re-check

- `StealthSweepAccount`: `validateUserOp` now only checks the signature and pays the prefund. `Exit` got
  `reserveAmount`. `exit()` first approves `reserveAmount` to the paymaster, then runs the sweep as a
  self-call inside try/catch (`sweep()`, self-only). A failing sweep (bad token, reverting destination, bad
  sink) cannot undo the approval, so the paymaster is still paid in postOp.
- `SweepPaymaster`: S mode requires `reserveAmount >= fee` and `callGasLimit >= MIN_STEALTH_CALL_GAS` (100k),
  so the approval cannot be starved of gas. Validation still reads only calldata, the sender's code,
  `strikes[sender]` and `FEE_TOKEN.balanceOf(sender)`. It returns a context, so **it must be staked**.
- Tests: forge 76/76 (new: no token storage written in validation; approval happens in execution; fee
  pulled when the sweep fails; reserve below fee rejected; low call gas rejected; `sweep` self-only).
  TS 20/20 (new: nested-mapping association test for the offline checker). Anvil e2e passes.

Re-check of the fixed contracts with the same bundler and tracer (`ts/e2e/erc7562/local-fixed.ts`): a local
geth `--dev` chain (chainId 1337) with the canonical EntryPoint v0.8 and SenderCreator bytecode copied from
Sepolia. Fresh StealthSweepAccount, SweepPaymaster (signer mode) and TestUSD; ops built by `buildExit`; bundled
through the bundler (`debug_bundler_sendBundleNow`). Results: `ts/e2e/erc7562/local-fixed-results.json`.

| Op (fixed contracts) | Paymaster unstaked | Paymaster staked (1 ETH, 1 day) |
| --- | --- | --- |
| A' token exit, signer-mode paymaster | rejected: EREP-050 (context), STO-010 (paymaster reads `strikes[sender]` and `balanceOf(sender)` while unstaked) | **accepted, 0 violations**, bundled, success, 345,313 gas |
| B' token exit, second key | not run | **accepted, 0 violations**, bundled, success, 314,533 gas |
| C' ETH exit, self-paid | n/a | **accepted, 0 violations**, bundled, success, 261,669 gas |

Not redeployed on Sepolia: the fixed contracts and a paymaster stake would need a new deployment, and the
stake (bundlers' minimum) would go over the 0.01 ETH demo cap.

## Privacy Pools withdrawal of the step-C deposit (5 Dec 2026)

`ts/e2e/pp-withdraw.ts` (one command: `npm run pp:withdraw`; `DRY_RUN=1` stops before submitting; exits with
code 2 while the ASP has not approved).

- ASP (0xbow testnet, `https://dw.0xbow.io`, `deposits-by-label`): label of the C deposit has review status
  **approved**. The ASP root built from `mt-leaves` equals `Entrypoint.latestRoot()`, and the state root equals
  `pool.currentRoot()`.
- Recipient: a fresh ERC-5564 scheme-1 stealth address of the demo recipient,
  [0xdaB66BA1Ef052109568537B14F9201b37E4213D5](https://sepolia.etherscan.io/address/0xdaB66BA1Ef052109568537B14F9201b37E4213D5).
  The script checks it never had a balance or a tx. Its ephemeral key and the new change note are in git-ignored
  `.demo-sepolia-notes.json`.
- Proof: a real Groth16 withdrawal proof from `@0xbow/privacy-pools-core-sdk` 0.1.15 (its `withdraw.wasm`/`zkey`).
  Full amount; the change commitment has value 0. Proving took about 3.3 s. snarkjs verify was true, and so was the
  pool's on-chain verifier `0x822f33Ed5Ac1d33ceed4EEC60A99b06e5053A00a.verifyProof`.
- Submission: through the public 0xbow testnet relayer (`testnet-relayer.privacypools.com`), using its signed
  fee commitment (14 bps). The deployer never touches the withdrawal, so nothing links it to the deposit.
  `MODE=self` would make the demo deployer call `Entrypoint.relay` with fee 0 instead.
- Tx: [0x95d2448f6df473abc1d241532e279e8ca0f3aebd44b097e7cfe2f8f9ff9ccea4](https://sepolia.etherscan.io/tx/0x95d2448f6df473abc1d241532e279e8ca0f3aebd44b097e7cfe2f8f9ff9ccea4),
  block 12277701, 1,011,369 gas, paid by the relayer `0x696fe46495688fc9e99bad2daf2133b33de364ea`.
- Result: the recipient holds 0.001282536099735702 ETH, which is 0.0012843341675703 minus the 14 bps relay
  fee. The note's nullifier is spent (`nullifierHashes` = true). The demo deployer spent 0 ETH on this step.
- ERC-5564 announcement: published later in the same-day redeploy, scheme 1, for this recipient and the
  0.001282536099735702 ETH it received. Tx
  [0x23a01e16d2c0b0b03f795a280fb7c0c90434a69774934ae588945a2832afdc4c](https://sepolia.etherscan.io/tx/0x23a01e16d2c0b0b03f795a280fb7c0c90434a69774934ae588945a2832afdc4c)
  (block 12277880, 35,736 gas). The ephemeral key is also in the git-ignored notes.

## Redeploy of the fixed contracts, unstaked paymaster (5 Dec 2026)

Sirius chose to redeploy the 44b1af7 contracts on Sepolia **without** a 1 ETH paymaster stake
(the demo deployer had 0.049 ETH). Script: `ts/e2e/redeploy-sepolia.ts`
(`CONFIRM_NETWORK=11155111 npm run e2e:redeploy:sepolia`). Public run record:
`ts/e2e/redeploy-sepolia-state.json`.

**The paymaster was unstaked at this redeploy** (the demo deployer had 0.049 ETH). Public ERC-4337
bundlers that enforce ERC-7562 would have rejected sponsored ops (EREP-050 / STO-010). Self-paid ops
have no paymaster and were accepted (C and C'). Sponsored A' in this redeploy was therefore submitted
by calling `EntryPoint.handleOps` directly from the demo deployer. Later the same day the deployer
was funded and the paymaster was staked; see the next section.

### New addresses (EntryPoint v0.8 unchanged)

| Contract | Address |
| --- | --- |
| StealthSweepAccount | [0xF4E801C29453f3a5511562Efa0Cc0b8a572d7391](https://sepolia.etherscan.io/address/0xF4E801C29453f3a5511562Efa0Cc0b8a572d7391) |
| SweepPaymaster (signer mode; **staked later the same day**, see below) | [0xfaFA252eE2829A9d61100d9252706EB75f23bF14](https://sepolia.etherscan.io/address/0xfaFA252eE2829A9d61100d9252706EB75f23bF14) |
| TestUSD (reused) | [0x8091feebc7bde64d7328ec2df3271401cb9ea9ae](https://sepolia.etherscan.io/address/0x8091feebc7bde64d7328ec2df3271401cb9ea9ae) |
| Paymaster signer | [0xC9cf412925e0D0064912BF1715160432975Da9cD](https://sepolia.etherscan.io/address/0xC9cf412925e0D0064912BF1715160432975Da9cD) |

The previous (buggy) deployment remains on chain:
StealthSweepAccount `0x1c31b8d76114f196be3c1cb76ebdbcc1cb9f701d`, SweepPaymaster
`0x6bc0c098a27563c550c3fcfb47a8f38041a92b97`. Do not use those for new exits.

### Transactions (all status 1, all from demo deployer 0xDAD6…Fd0e, chain 11155111)

| Step | Tx | Block | Gas |
| --- | --- | --- | --- |
| Deploy StealthSweepAccount | [0x9b08d835…183b71](https://sepolia.etherscan.io/tx/0x9b08d835a6cdb29331753b93cc35799969bafd16e9efb78234948b5fb0183b71) | 12277869 | 5,303,055 |
| Deploy SweepPaymaster | [0xb1ea9e80…b80e03](https://sepolia.etherscan.io/tx/0xb1ea9e8040a53438b7d59416683a6e7a99301230ed6cd24866ac183ae1b80e03) | 12277870 | 15,310,347 |
| A': mint 100 tUSD to stealth [0x0F6C1Ad9…824c37](https://sepolia.etherscan.io/address/0x0F6C1Ad9FB912d37EB7386869D756706BD824c37) | [0x16df0f07…07f30e](https://sepolia.etherscan.io/tx/0x16df0f071c34cfe9649d94cdf3a110050e13c087decdcbade38d7c8d1907f30e) | 12277871 | 140,351 |
| A': ERC-5564 announce, scheme 3 | [0x6adcacaa…0c32a0](https://sepolia.etherscan.io/tx/0x6adcacaa6523b17255730cb0a82fb7f20339ffc5b4a6418a5fcca28d020c32a0) | 12277872 | 105,368 |
| Paymaster EntryPoint deposit 0.000163 ETH (exactly A' maxCost; not a stake) | [0x7e430b56…2fdd93](https://sepolia.etherscan.io/tx/0x7e430b562c9d075a1ea03b1c9ca24713b24fdf7ec7092a484a8ee496a92fdd93) | 12277874 | 146,543 |
| **A' handleOps** (sponsored, type-4, 1 authorization). Op success, 675,490 gas. Dest [0x9Df9945b…b7D1B71](https://sepolia.etherscan.io/address/0x9Df9945b334637cA216FF70690a6101BAb7D1B71) holds 99.511 tUSD (0.489 tUSD fee pulled in postOp). | [0x073c68e3…2588eb](https://sepolia.etherscan.io/tx/0x073c68e353bde1452a682bb296a0a23da3128901db85407e60b6256b0a2588eb) | 12277875 | 797,866 |
| C': send 0.000328 ETH to stealth [0x8359fdFd…95fD55C](https://sepolia.etherscan.io/address/0x8359fdFd44D9D6fe7F47154450754B96795fD55C) | [0xfe672598…c53b3c](https://sepolia.etherscan.io/tx/0xfe67259856f782b589000606890facdfc6eba883bd53aa97b49607109ec53b3c) | 12277876 | 204,600 |
| C': ERC-5564 announce, scheme 3 | [0x264868b4…ee6cc2](https://sepolia.etherscan.io/tx/0x264868b470a4cca32ba33e1c18df9322d1ad27b801ea80c9b95818fe47ee6cc2) | 12277877 | 105,368 |
| **C' handleOps** (self-paid, type-4, 1 authorization, no paymaster). Op success, 487,507 gas. Dest [0xBB0F74ff…478F09](https://sepolia.etherscan.io/address/0xBB0F74ff1333Fb01Cc96d3F2D043b2d60C478F09) holds 0.0002 ETH. | [0x523516ef…7fe193](https://sepolia.etherscan.io/tx/0x523516ef4e001f197db26d9429544d73d5f26caf722bd31a516597bf8d7fe193) | 12277878 | 537,922 |
| ERC-5564 announce, scheme 1, for the earlier PP withdrawal recipient 0xdaB66BA1…4213D5 | [0x23a01e16…afdc4c](https://sepolia.etherscan.io/tx/0x23a01e16d2c0b0b03f795a280fb7c0c90434a69774934ae588945a2832afdc4c) | 12277880 | 35,736 |

Both UserOperation events have `success = true`. Independently re-checked: every receipt `status = 0x1` on chain 11155111.

### Cost

Demo deployer started this run at 0.049202176130563597 ETH and ended at 0.048701921850275139 ETH.
Balance drop: **0.000500254280288458 ETH**. Of that, 0.000162054723346940 ETH is still the paymaster's
EntryPoint deposit (later topped up and used after staking; see below), and 0.0002 ETH sits at dest C'. Gas was cheap
(~0.001 gwei); the rest is leftover C' prefund credited to that stealth's EntryPoint deposit.

## Paymaster stake and public-bundler sponsored op (5 Dec 2026)

After the demo deployer was funded to 1.688701921850275139 ETH, the same key staked the
redesigned SweepPaymaster in EntryPoint v0.8 and a sponsored A'-style op was sent through a
**public** bundler (not direct `handleOps`). Script: `ts/e2e/stake-bundle-sepolia.ts`
(`CONFIRM_NETWORK=11155111 npm run e2e:stake-bundle:sepolia`). Public record:
`ts/e2e/stake-bundle-sepolia-state.json`. Contracts were not changed.

### Stake and deposit

Via the paymaster's own `addStake` / `deposit` (BasePaymaster, `onlyOwner` = the demo deployer).

| Step | Tx | Block | Gas | Status |
| --- | --- | --- | --- | --- |
| `addStake(86400)` with 1 ETH | [0xd788f9180071d973c1c3ac919e05fcc3a08fb7a1fa07c75f22f34c2122de648d](https://sepolia.etherscan.io/tx/0xd788f9180071d973c1c3ac919e05fcc3a08fb7a1fa07c75f22f34c2122de648d) | 12277940 | 151,675 | 1 |
| Deposit top-up 0.04983794527665306 ETH (to 0.05 total) | [0x80a6209904c46c8c42e5be8180539d12494d83b31aaf8b5ff59e3841a4a356e6](https://sepolia.etherscan.io/tx/0x80a6209904c46c8c42e5be8180539d12494d83b31aaf8b5ff59e3841a4a356e6) | 12277941 | 48,623 | 1 |

`EntryPoint.getDepositInfo(0xfaFA252eE2829A9d61100d9252706EB75f23bF14)` after the stake+deposit, before the sponsored op:

- `deposit` = 0.05 ETH
- `staked` = true
- `stake` = 1e18 (1 ETH)
- `unstakeDelaySec` = 86400
- `withdrawTime` = 0

After the sponsored op (paymaster paid the bundler): `deposit` = 0.049964316950949750 ETH, stake and delay unchanged, still `staked=true`.

ERC-7562: no contract changes. Returning a context and reading `strikes[sender]` / `balanceOf(sender)` is allowed for a staked paymaster (EREP-050 / STO-010). This was already shown with the reference bundler in safe mode in `ts/e2e/erc7562/local-fixed.ts` (A', B', C' accepted, 0 violations). A public bundler then confirmed it on live Sepolia: Candide's `eth_estimateUserOperationGas` succeeded, and it included the op.

### Bundlers tried

| Bundler | Endpoint | Result |
| --- | --- | --- |
| Pimlico public (no API key) | `https://public.pimlico.io/v2/11155111/rpc` | Lists EntryPoint v0.8. `eth_estimateUserOperationGas` returned an internal error (trace ids `ba24a843…`, `2969b495…`). `eth_sendUserOperation` returned `AA34 signature error` (-32507). The same signed-op shape was later accepted by Candide, so this looks like a Pimlico-public issue with this EIP-7702 UserOp, not a stake or ERC-7562 failure. |
| **Candide public (no API key)** | `https://api.candide.dev/public/v3/11155111` | Lists EntryPoint v0.8. Estimate succeeded. First send asked for a higher `preVerificationGas` (min `0x3b7cc`); the rebuilt op was accepted and included. |
| Etherspot testnet v2 | `https://testnet-rpc.etherspot.io/v2/11155111` | Rejects without an API key (`Api key not found`). Not used for send. |

The local eth-infinitism reference bundler in safe mode was not required: a keyless public bundler already included the op. (That local bundler also has a known type-4 submission bug on chain 11155111.)

### Sponsored op A2 (scheme 3 token sweep, signer-mode paymaster)

Mint and announce were still sent by the demo deployer; inclusion of the UserOp was not.

| Step | Tx | Block | Gas | Status |
| --- | --- | --- | --- | --- |
| Mint 100 tUSD to stealth [0x8d88f0a8…2cCa42](https://sepolia.etherscan.io/address/0x8d88f0a85e5b56b19113F4ADE136a2D8812cCa42) | [0x7037311fdaea20f343510bf8cb341931b2ebcc6a084ef330e6508dabf818412a](https://sepolia.etherscan.io/tx/0x7037311fdaea20f343510bf8cb341931b2ebcc6a084ef330e6508dabf818412a) | 12277942 | 140,351 | 1 |
| ERC-5564 announce, scheme 3 | [0xfb49b4e526ca438970aa7217c372122b83bc71285820bfe51cd7c2db12707c6d](https://sepolia.etherscan.io/tx/0xfb49b4e526ca438970aa7217c372122b83bc71285820bfe51cd7c2db12707c6d) | 12277943 | 105,368 | 1 |
| **handleOps via Candide public bundler** [0x3cfDc212…6a7a89](https://sepolia.etherscan.io/address/0x3cfDc212769c890907bcE93D3d8C2c53dE6a7a89) (not the demo deployer) | [0x033c3e0eecc58e2263bd7332557d89d1143750864b94269f46cfb362b3a86032](https://sepolia.etherscan.io/tx/0x033c3e0eecc58e2263bd7332557d89d1143750864b94269f46cfb362b3a86032) | 12277947 | 602,038 | 1 |

- userOpHash: `0xfe354333318c90853a40137237188c5054fa03aa34fe7e779180a3fbd85c0cea`
- Candide `UserOperationEvent.success = true`; on-chain receipt status 1; `to` is EntryPoint v0.8.
- Fresh dest [0xc4afA9763B61105D5d2e1b9De8B63a2d68a7e20B](https://sepolia.etherscan.io/address/0xc4afA9763B61105D5d2e1b9De8B63a2d68a7e20B) holds 99.445 tUSD (0.555 tUSD paymaster fee). The fee is a little higher than the earlier direct-`handleOps` A' because the bundler required more `preVerificationGas`.

### Cost

Deployer 1.688701921850275139 → 0.638863529372772697 ETH. Drop: **1.049838392477502442 ETH**, of which 1 ETH is the paymaster stake (locked 1 day, withdrawable after `unlockStake` + the delay) and ~0.05 ETH is the still-available EntryPoint deposit (0.049964316950949750 ETH after the op). The bundled UserOp was paid from that deposit, not by the deployer. Mainnet and Base balances of the deployer stayed 0.
