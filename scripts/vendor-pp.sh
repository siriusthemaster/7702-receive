#!/usr/bin/env bash
# Copy the Privacy Pools sources and their dependencies from the LOCAL checkout (read only, nothing is fetched).
# Source: /workspace/vit/privacy-pools, branch feat/stealth-withdrawals, commit e93fc5a.
# contracts/lib/pp is committed; contracts/lib/pp-deps (about 5 MB of OZ, Poseidon, LeanIMT) is git-ignored.
set -euo pipefail
PP="${PP_REPO:-/workspace/vit/privacy-pools}"
cd "$(dirname "$0")/../contracts/lib"
[ "$(git -C "$PP" rev-parse --short HEAD)" = "e93fc5a" ] || echo "warning: privacy-pools HEAD is not e93fc5a"
rm -rf pp/src pp-deps && mkdir -p pp pp-deps
cp -r "$PP/packages/contracts/src" pp/src
cp -r "$PP/packages/contracts/node_modules/@openzeppelin/contracts" pp-deps/oz-5.1.0
cp -r "$PP/packages/contracts/node_modules/@openzeppelin/contracts-upgradeable" pp-deps/oz-upgradeable-5.0.2
cp -r "$PP/node_modules/poseidon-solidity" pp-deps/poseidon-solidity
cp -r "$PP/node_modules/@zk-kit/lean-imt.sol" pp-deps/lean-imt-sol
echo "privacy-pools sources vendored"
