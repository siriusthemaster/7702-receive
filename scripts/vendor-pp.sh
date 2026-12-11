#!/usr/bin/env bash
# Copy the Privacy Pools sources from a LOCAL checkout (read only, nothing is fetched).
# Source default: /workspace/vit/privacy-pools, branch feat/stealth-withdrawals, commit e93fc5a.
# contracts/lib/pp is committed; contracts/lib/pp-deps is git-ignored and installed by vendor-pp-deps.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PP="${PP_REPO:-/workspace/vit/privacy-pools}"
cd "$ROOT/contracts/lib"
if [[ -d "$PP" ]]; then
  [ "$(git -C "$PP" rev-parse --short HEAD)" = "e93fc5a" ] || echo "warning: privacy-pools HEAD is not e93fc5a"
  rm -rf pp/src && mkdir -p pp
  cp -r "$PP/packages/contracts/src" pp/src
  echo "privacy-pools sources vendored"
else
  echo "PP_REPO not found; leaving committed contracts/lib/pp in place"
fi
bash "$ROOT/scripts/vendor-pp-deps.sh"
