#!/usr/bin/env bash
# D-108 Option A formal verification: Foundry stateful invariants seeded from the commit SHA, plus the
# Halmos check_* proofs against the real StealthSweep7702 and PinnedSweepEntry7702.
# Usage: scripts/fv-d108.sh [commit-sha]   (default: git rev-parse HEAD)
# Local only: no network, no keys, no broadcast.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SHA="${1:-$(git -C "$ROOT" rev-parse HEAD)}"
SEED="0x${SHA}"
cd "$ROOT/contracts"
echo "D-108 commit ${SHA}"
echo "D-108 fuzz seed ${SEED}"
forge test --match-path 'test/invariant/OptionAInvariant.t.sol' --fuzz-seed "${SEED}"
forge test --match-path 'test/OptionABytecode.t.sol'
halmos --match-contract OptionASymbolic --solver-timeout-assertion 60000 --statistics
