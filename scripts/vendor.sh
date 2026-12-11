#!/usr/bin/env bash
# Re-create the vendored Solidity dependencies at pinned commits (local build only).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/contracts/lib"
clone() { [ -d "$1" ] || git clone -q --depth 1 --branch "$2" "$3" "$1"; [ "$(git -C "$1" rev-parse HEAD)" = "$4" ] || { echo "$1: unexpected commit"; exit 1; }; }
clone account-abstraction v0.8.0 https://github.com/eth-infinitism/account-abstraction.git 4cbc06072cdc19fd60f285c5997f4f7f57a588de
clone solady v0.1.26 https://github.com/Vectorized/solady.git acd959aa4bd04720d640bf4e6a5c71037510cc4b
clone openzeppelin-contracts v5.4.0 https://github.com/OpenZeppelin/openzeppelin-contracts.git c64a1edb67b6e3f4a15cca8909c9482ad33a02b0
[ -d kernel ] || { git clone -q https://github.com/zerodevapp/kernel.git kernel && git -C kernel checkout -q c960b42d2ed4adb0d5328f6e762962debdf8e57a; }
echo "vendored deps OK"
bash "$ROOT/scripts/vendor-pp-deps.sh"
