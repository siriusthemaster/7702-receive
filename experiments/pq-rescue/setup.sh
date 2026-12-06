#!/usr/bin/env bash
# Stage dependencies (kept out of git): glaux v0.1.1 verifier (MIT, (c) its authors) and erc8441-ts.
set -euo pipefail
cd "$(dirname "$0")"
[ -d work/glaux ] || git clone --depth 1 --branch v0.1.1 https://github.com/bernalli/glaux work/glaux
mkdir -p src/vendor
cp work/glaux/src/GlauxSlhVerifier.sol src/vendor/
sha256sum src/vendor/GlauxSlhVerifier.sol   # expect 671e2814d75c0f1e943a1473a84f9bd9f3cb60e45e8cb1db9849b1ea24cba357
[ -d work/erc8441-ts ] || git clone --branch feat/erc8810-backup https://github.com/siriusthemaster/erc8441-ts work/erc8441-ts
(cd work/erc8441-ts && npm ci --silent)
python3 -c "import slhdsa" 2>/dev/null || echo "needs: pip install slh-dsa (or set SLH_PY to a python that has it)"
forge build
# Run (local only):
#   anvil --fork-url <sepolia rpc> --chain-id 11155111 --port 8547 &
#   SEPOLIA_RPC_URL=http://127.0.0.1:8547 forge test -vv
