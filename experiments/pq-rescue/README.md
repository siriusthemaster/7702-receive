# Layer B: PQ rescue path for a one-time stealth address (local Sepolia fork)

Date: 2026-12-06. Research prototype, unreviewed, NOT for funds. Local only: forge tests against an anvil fork of
Sepolia. No public-network transactions, no keystores. Keys come from a PUBLIC test seed (`script/fixture.ts`) and
forge's throwaway addresses.

## What the test shows

1. A sender makes a normal ERC-8441 scheme 3 payment with erc8441-ts (one-time address `E`, 1,121 byte ephemeral key,
   view tag) and announces it on the canonical ERC-5564 Announcer on the fork. It pays 1 ETH and 100 USDC (Circle
   Sepolia USDC) to a counterfactual vault `V` bound to `E` (binding below).
2. The recipient `R` registered its PQ key in ERC-8810 (`commitment = keccak256(alg || pk)`, rotation hash from the
   erc8441-ts backup module) 30 days earlier. ERC-8810 is not deployed on Sepolia, so the test reads the mainnet
   runtime of `0x0000000000002128fD14004c9f5EA831e93f2022` (read-only), checks its code hash
   (`0x7f1f7624...c59d`, same as erc8441-ts) and places it at the same address in the fork.
3. secp256k1 breaks (simulated by tripping the canary). The holder of only the SLH-DSA key sweeps ETH and USDC from
   `V` with one SLH-DSA-SHA2-128s signature, verified by glaux `GlauxSlhVerifier` v0.1.1.
4. Attacker cases (all revert or find nothing):
   - has `E`'s secp256k1 key and its own SLH-DSA key: `BadKey`; the ECDSA path is closed after the break: `EcdsaDisabled`.
   - points `V` at its own, earlier ERC-8810 entry: `BadBinding`; binding `E` to its own entry gives another address with 0 funds.
   - forges `R`'s ECDSA key and calls `register` again: ERC-8810 keeps the original commitment (only `contestedAt` is set), sweep with its key: `BadKey`; the honest holder still sweeps.
   - writes the first ERC-8810 entry of an unregistered recipient after the break: `RegisteredTooLate`.
   - front-runs with another destination: `BadSignature`; replays a used signature: `BadSignature`.

`forge test`: 9 passed, 0 failed (fork block 12282071 to 12282074).

## Binding of the one-time address to the commitment

```
E     = ERC-5564 stealth address from scheme 3 (unchanged, announced as usual)
R     = recipient's ERC-6538 registrant, which also holds an ERC-8810 entry (alg, commitment)
blind = keccak256("eph.pqrescue.blind.v0" || ss)          ss = scheme 3 hybrid payment secret
bind  = keccak256(abi.encode(keccak256("eph.pqrescue.bind.v0"), R, blind))
V     = CREATE2(factory, keccak256(abi.encode(E, bind)), ERC-1167 clone of PqRescueVault)
```

- The sender pays `V`, not `E`. `V`'s address fixes `(E, R)`: no key can change it after the payment.
- The PQ key is not stored in `V`: `pqSweep` reveals `R` and `blind`, and checks `pk` against `R`'s ERC-8810 entry.
  ECDSA can never change that entry after its first write; rotation needs ERC-8810's hash secret, so a legitimate
  rotation keeps working.
- Without `ss` nobody can link `V` to `E` or `R`. The everyday ECDSA sweep reveals only `E` and `bind`.
- Scanners do not change: the announcement still carries `E`; the recipient derives `V` from `E` and `ss`.
- Why not a 7702-delegated EOA: whoever holds the secp256k1 key can always sign a new delegation, so no binding
  inside the EOA survives a break. A counterfactual contract address can.

## Assumptions (all must hold)

1. `R`'s ERC-8810 entry was written before secp256k1 broke. After a public break the vault rejects entries first
   written at or after the break time.
2. The sender checks that `R` has an ERC-8810 entry with a known `alg` before paying `V`; otherwise it pays `E` as today.
3. `ss` stays secret. Under scheme 3 that needs ML-KEM-768 to hold, and the one-time key also needs `ss`, so breaking
   secp256k1 alone does not give `E`'s key while `E` has never signed.
4. The ECDSA path closes only when `QuantumCanary` trips: anyone who can sign for its nothing-up-my-sleeve address
   (`0x0A6AAe370C75e1c8460Dd7a117AA0C0c74d3B3FD`, derived on chain in the constructor) proves a break. A silent
   attacker will not trip it. That is acceptable only because of assumption 3: before `E` signs, its public key is not
   on chain. The real exposure is the ECDSA sweep itself (public key in the mempool), which is why layer A sweeps early.
5. SLH-DSA has no EIP-7932 number yet. `alg = 0x51` and the key derivation from the 24-word seed
   (`keccak256(abi.encode(keccak256("PQRecoveryRegistry/slh-dsa-sha2-128s/experimental-v0"), E, R))`, then
   SHAKE256 to the three FIPS 205 seeds) are experimental and specified nowhere else.
6. glaux is unreviewed and says not to hold real funds. No canonical deployment.

## Gas (forge, Prague, Sepolia fork)

| What | Gas |
| --- | --- |
| Deploy and init the vault clone (first sweep only) | 130,596 |
| `pqSweep` ETH + USDC, execution | 1,156,757 |
| `pqSweep` calldata, 8,228 bytes (EIP-2028) | 128,468 (EIP-7623 floor 342,170 incl. 21,000, not binding) |
| `pqSweep` tx total, about | 1.31M (1.44M with the deploy in the same tx) |
| `ecdsaSweep` ETH + USDC, execution (baseline) | 152,496 |
| One-time ERC-8810 `register` | paid once per recipient, not per payment |

About 8.6 times the ECDSA baseline on execution. Rescue only, never the everyday path; it does not fit ERC-4337
limits (8,192 bytes, 500k verification gas), so it is a plain transaction any relayer can send.

## Known limits

- One ERC-8810 key per recipient: a PQ rescue reveals `pk` and `R` and links the rescued vaults to `R`.
- Needs a sender change (pay `V`), so wallets must opt in; plain ERC-5564 senders still pay `E`.
- Calls with a revealed `pk` cost about 1.16M execution gas each; batch sweeps are future work.
- Tokens only by explicit list; NFTs and rebasing tokens are not handled.

## Reproduce

`./setup.sh`, then start `anvil --fork-url <sepolia rpc> --chain-id 11155111 --port 8547` and run
`SEPOLIA_RPC_URL=http://127.0.0.1:8547 SLH_PY=python3 ERC8441_TS=work/erc8441-ts forge test -vv`.
`MAINNET_RPC_URL` (read-only) is used once to copy the ERC-8810 runtime.
