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

- ERC-7562 trace check: public RPC has no `debug_traceTransaction`, so the offline checker was not run on this tx.
- Privacy Pools withdrawal: needs a real ZK proof and an ASP-approved root. Only the deposit was run. Note secrets are in the secrets dir, not here.
- `sepolia-state.json` holds public data only. Keys are in `/home/box/.secrets/sepolia-7702-keys.json` (mode 600).

## Gasless exit run (`ts/e2e/exit4337.ts`): waiting for funding

Second Sepolia script, for the 7702 + ERC-4337 exit (StealthSweepAccount + hardened SweepPaymaster). It deploys
StealthSweepAccount and a signer-mode SweepPaymaster against the canonical EntryPoint v0.8, reuses TestUSD,
PrivateReceiveModule and PrivacyPoolsSink from the table above, then runs: A scheme 3 token exit via the
paymaster to a fresh address, B scheme 1 token exit via the paymaster, C scheme 3 ETH exit (self-paid prefund)
into the real 0xbow ETH pool. It uses only a fresh demo key from the git-ignored `ts/e2e/.demo-keys.json`,
with a hard budget of 0.012 ETH. The deployer `0xDAD6bDc890953058b5B58838eeE1C81ecC25Fd0e` holds 0 ETH, so the
script stops with `NEEDS FUNDING` before sending anything. The SweepPaymaster deployed in run 1 above is the
old, unhardened version.

```
NETWORK=sepolia CONFIRM_NETWORK=11155111 SEPOLIA_RPC_URL=... npm run e2e:exit:sepolia
```
