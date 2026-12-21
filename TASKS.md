# TASKS.md: 7702-receive

Prioritized queue for the scheduled Claude Code runs. Rules: see "Task queue" in `CLAUDE.md`.
Status values: `open`, `in progress (PR #n)`, `done`, `blocked`. Highest priority first.

Required checks for every task: `./scripts/vendor.sh`, `(cd contracts && forge build && forge test --no-match-path 'test/pp/**')`, `(cd ts && npm test)`.

## T1: Fix the TypeScript typecheck error in eip7851Model.ts and add typecheck to CI

- Status: in progress (PR #18)
- Why: `(cd ts && npm run typecheck)` fails on `master` (13 Dec 2026): `src/eip7851Model.ts(103,32): error TS2352: Conversion of type 'null' to type ...`, introduced with the EIP-7851 reference model in PR #6. CI does not run typecheck, so the failure went unnoticed.
- Do: fix the cast without changing runtime behaviour (for example narrow `pending` before the cast, or cast through `unknown` only if the value is provably non-null). Then add `npm run typecheck` to the `typescript` job in `.github/workflows/ci.yml`.
- Acceptance criteria:
  - `(cd ts && npm run typecheck)` exits 0.
  - `vectors/eip-7851/cases.json` is unchanged (`npm run vectors:7851` reproduces it).
  - CI runs typecheck.
  - Required checks pass.
- Files likely touched: `ts/src/eip7851Model.ts`, `.github/workflows/ci.yml`.

## T2: Update the stale EIP-7851 vector proposal doc after cases 3 to 5

- Status: in progress (PR #TBD)
- Why: `docs/EIP-7851-test-vectors-proposal.md` still says "Cases 3 to 5 follow from the EIP text and are not yet backed by a test." PR #6 added `ts/src/eip7851Model.ts`, `vectors/eip-7851/cases.json` (15 cases, c1 to c5e), `ts/test/eip7851Vectors.test.ts` and `contracts/test/aa/Sweep7851Cases.t.sol`.
- Do: update the status paragraph to point to those files and say which cases they back, keeping the harness limit (revm cannot hold `0xef0101` code). Do not submit anything anywhere.
- Acceptance criteria:
  - The doc no longer says cases 3 to 5 lack tests, and every file it names exists.
  - Required checks pass.
- Files likely touched: `docs/EIP-7851-test-vectors-proposal.md`.

## T3: Delegate code hash mismatch, documented and tested end to end (issue #4)

- Status: open
- Why: open issue #4. The TS guard already refuses a mismatching code hash with `unpinned-codehash` (`ts/test/delegateGuard.test.ts`), and `contracts/test/aa/Ecrecover8151.t.sol` tests a RECOVER-style harness. The issue asks for the sweep path itself and a README section, which are still missing.
- Do: check what is already covered. Add a Foundry test that etches different runtime code at the delegate address, runs the sweep path named in the issue, and expects the specific revert; add a TS test only for a case not yet covered. Add a README section "What happens if the delegate code changes" describing the refusal and how to update the pin in `contracts/src/vendor/StealthSweep7702CodeHash.sol` and `PINNED_RUNTIME_CODEHASHES`.
- Acceptance criteria:
  - The mismatch path is tested with the exact error.
  - README has the new section.
  - Required checks pass, and `(cd ts && npm run typecheck)` passes if T1 is merged.
  - PR description references #4.
- Files likely touched: `contracts/test/...`, `ts/test/delegateGuard.test.ts`, `README.md`.

## T4: Update the README test counts

- Status: open
- Why: README "Run" says "76 tests" for `forge test` and "20 tests" for `npm test` in `ts/`. On `master` on 13 Dec 2026, `forge test --no-match-path 'test/pp/**'` reports 114 passed and `npm test` in `ts/` reports 55 passed.
- Do: update both counts with the date checked, and say that the `test/pp/**` tests are excluded unless ffi and the Privacy Pools helpers are available.
- Acceptance criteria:
  - Counts match local runs on the PR branch.
  - Required checks pass.
- Files likely touched: `README.md`.
