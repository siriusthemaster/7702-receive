#!/usr/bin/env bash
# Install Privacy Pools Solidity dependencies at pinned npm versions into
# contracts/lib/pp-deps (gitignored). Used by CI and local builds.
# Versions match privacy-pools packages/contracts:
#   @openzeppelin/contracts 5.1.0
#   @openzeppelin/contracts-upgradeable 5.0.2
#   poseidon-solidity 0.0.5
#   @zk-kit/lean-imt.sol 2.0.0
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/contracts/lib/pp-deps"

have() {
  local dir="$1" name="$2" ver="$3"
  local pj="$dir/package.json"
  [[ -f "$pj" ]] || return 1
  PJ="$pj" NAME="$name" VER="$ver" node -e "const p=JSON.parse(require('fs').readFileSync(process.env.PJ,'utf8')); process.exit(p.name===process.env.NAME && p.version===process.env.VER ? 0 : 1)"
}

if have "$DEST/oz-5.1.0" "@openzeppelin/contracts" "5.1.0" \
  && have "$DEST/oz-upgradeable-5.0.2" "@openzeppelin/contracts-upgradeable" "5.0.2" \
  && have "$DEST/poseidon-solidity" "poseidon-solidity" "0.0.5" \
  && have "$DEST/lean-imt-sol" "@zk-kit/lean-imt.sol" "2.0.0"
then
  echo "pp-deps already at pinned versions"
  exit 0
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cd "$TMP"
npm pack --silent @openzeppelin/contracts@5.1.0
npm pack --silent @openzeppelin/contracts-upgradeable@5.0.2
npm pack --silent poseidon-solidity@0.0.5
npm pack --silent @zk-kit/lean-imt.sol@2.0.0

extract() {
  local tgz="$1" dest="$2"
  rm -rf "$dest"
  mkdir -p "$dest"
  tar -xzf "$tgz" --strip-components=1 -C "$dest"
}

mkdir -p "$DEST"
extract openzeppelin-contracts-5.1.0.tgz "$DEST/oz-5.1.0"
extract openzeppelin-contracts-upgradeable-5.0.2.tgz "$DEST/oz-upgradeable-5.0.2"
extract poseidon-solidity-0.0.5.tgz "$DEST/poseidon-solidity"
extract zk-kit-lean-imt.sol-2.0.0.tgz "$DEST/lean-imt-sol"
echo "pp-deps installed (OZ 5.1.0, OZ-upgradeable 5.0.2, poseidon-solidity 0.0.5, lean-imt.sol 2.0.0)"
