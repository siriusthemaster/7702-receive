# ERC-7562 replay

Validator: the eth-infinitism reference bundler in safe mode, with geth's native `erc7562Tracer`. That is
the bundler's primary path (`ERC7562Parser.requireCompliance`). Results and tables are in `../SEPOLIA.md`.

- `replay-geth.ts`: replays the exact Sepolia ops A, B, C (anvil fork -> prestate -> geth genesis -> bundler).
  `STAKE_PM=1` marks the paymaster as staked in the genesis.
- `local-fixed.ts`: deploys the current contracts on a local geth (chainId 1337), then submits and bundles
  A', B', C' with an unstaked paymaster and then a staked one.
- `fake-now.mjs`: shifts the bundler's wall clock to the original block time. The bundler checks
  `validUntil` against `Date.now()`.
- `*-results*.json`: the recorded results. `logs/` (git-ignored) holds the genesis files and the
  bundler and geth logs.

## Tooling (outside the repo)

Defaults are under `/workspace/vit/erc7562-tools`. Override them with `ERC7562_TOOLS`, `GETH_BIN`, `REF_BUNDLER_DIR` and `ANVIL_BIN`. These build steps are approximate:

```sh
GOBIN=$TOOLS/bin go install github.com/ethereum/go-ethereum/cmd/geth@v1.17.11   # has erc7562Tracer
git clone https://github.com/eth-infinitism/bundler $TOOLS/ei-bundler && cd $TOOLS/ei-bundler   # master aae7714
git submodule update --init --recursive        # account-abstraction pinned at cc3893b (EntryPoint v0.8)
yarn && (cd submodules/account-abstraction && yarn && yarn --cwd contracts prepack)
yarn hardhat-compile && npx lerna run tsc --scope '@account-abstraction/*' -- --skipLibCheck
```

Two local edits to the bundler's build output (not upstream):

1. `packages/sdk/dist/src/PreVerificationGasCalculator.js`: `ChainConfigs` gets `11155111: exports.MainnetConfig`.
   The bundler only ships PVG parameters for chainIds 1 and 1337; without them it computes NaN.
2. `packages/validation-manager/dist/src/ERC7562Parser.js`: at the top of `requireCompliance`, a
   non-bailing `parseResults` pass prints `ERC7562_ALL_VIOLATIONS [...]`, so every violated rule is
   reported, not only the first. The pass/fail verdict is unchanged.

Notes:

- An RPC with historical state is needed for the fork (default `rpc.sepolia.ethpandaops.io`). publicnode
  prunes after about 128 blocks.
- Use `FORK_RPC` to override.
- The bundler's own bundling of the replayed Sepolia ops fails before sending: its ethereumjs `Common` has
  no chain 11155111 for type-4 txs. Inclusion of those ops is already proven on Sepolia. The local chain
  uses chainId 1337, so bundling works there.
- Pimlico Alto 0.0.21 in safe mode on anvil was tried first. It fails to decode the v0.8
  `DelegateAndRevert` simulation result, so it was not used.
