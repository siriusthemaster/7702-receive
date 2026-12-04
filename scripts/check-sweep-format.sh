#!/usr/bin/env bash
# Verify the vendored StealthSweep7702 body still matches the SDK 0.3.0 source (read only).
set -euo pipefail
UP=/workspace/tacit_stealth_spec/sdk/contracts/src/StealthSweep7702.sol
MINE="$(dirname "$0")/../contracts/src/vendor/StealthSweep7702.sol"
if diff <(tail -n +3 "$MINE") "$UP" >/dev/null; then echo "StealthSweep7702: identical to SDK ($(md5sum "$UP" | cut -d' ' -f1))"; else echo "StealthSweep7702: DRIFT from SDK, re-vendor"; exit 1; fi
