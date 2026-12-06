#!/usr/bin/env bash
# Fetch glaux v0.1.1 and stage the verifier source (kept out of git; MIT, (c) its authors).
set -euo pipefail
cd "$(dirname "$0")"
[ -d work/glaux ] || git clone --depth 1 --branch v0.1.1 https://github.com/bernalli/glaux work/glaux
mkdir -p src/vendor
cp work/glaux/src/GlauxSlhVerifier.sol src/vendor/
sha256sum src/vendor/GlauxSlhVerifier.sol   # expect 671e2814d75c0f1e943a1473a84f9bd9f3cb60e45e8cb1db9849b1ea24cba357
forge build
