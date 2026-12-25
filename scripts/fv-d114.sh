#!/usr/bin/env bash
# D-114 7702-receive authorization and sweep atomicity: Foundry stateful invariants seeded from the commit
# SHA (the seed is printed first), plus the Halmos check_* proofs on the real PrivateReceive7702 and
# StealthSweep7702 runtime code.
# Usage: scripts/fv-d114.sh [commit-sha]   (default: git rev-parse HEAD)
# Local only: no network, no keys, no broadcast.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SHA="${1:-$(git -C "$ROOT" rev-parse HEAD)}"
SEED="0x${SHA}"
cd "$ROOT/contracts"
echo "D-114 commit ${SHA}"
echo "D-114 fuzz seed ${SEED}"
forge test --match-path 'test/invariant/ReceiveAtomicityInvariant.t.sol' --fuzz-seed "${SEED}" -vv
halmos --match-contract ReceiveAtomicitySymbolic --solver-timeout-assertion 60000 --statistics
