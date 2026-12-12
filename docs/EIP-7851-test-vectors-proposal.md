# Proposal: test vectors for EIP-7851 atomic delegate + sweep (DRAFT, not submitted)

Status: draft for a possible ethereum/EIPs PR (assets/eip-7851/). Not opened; waits for Sirius's "áno". Semantics only, taken from the EIP-7851 text on master (12 Dec 2026, after EIPs PR 12884): opcode `SETSELFDELEGATE = 0xA7`, access gas 100, write gas 9000, pending indicator written when the top-level frame ends, pending indicators follow normal revert semantics. The executable evidence behind cases 1 and 2 (and a refused self-delegate that rolls the whole batch back) is the local harness in `contracts/test/aa/Sweep7851Atomic.t.sol` (commit e0d8d6b: revm cannot hold `0xef0101`, so the pending indicator is modelled in harness storage inside the same call tree) and `ts/test/atomicSweep7851.test.ts`. Cases 3 to 5 follow from the EIP text and are not yet backed by a test. It is not a client implementation; a client test would replace the harness with the real opcode.

Actors: `A` an undelegated EOA (the stealth output) holding value; `D` the initial delegate (a sweep delegate whose code can execute `SETSELFDELEGATE`); `D2` the new delegate; `R` the relayer that sends the type-4 transaction; `T` the sweep destination. `D.sweepAndLock(T, D2, mode)` sweeps A's balance to `T`, then in a sub-call executes `SETSELFDELEGATE(D2)`, then behaves per `mode`.

| # | Case | Transaction | Expected post-state of `A` | Other expectations |
|---|---|---|---|---|
| 1 | atomic success | type 4 from `R`, authorization (A -> D, nonce 0), call `A.sweepAndLock(T, D2, ok)` | code `0xef0101 \|\| D2`; nonce 1 | `T` holds the swept value; receipt status 1 |
| 2 | top-level revert after SETSELFDELEGATE | same, `mode = revert at top level` | code `0xef0100 \|\| D` (authorization survives the revert, as under EIP-7702); nonce 1; no pending indicator | sweep rolled back: `A` keeps its value, `T` unchanged; receipt status 0 |
| 3 | SETSELFDELEGATE inside an intermediate frame that later reverts, outer call succeeds | same; `SETSELFDELEGATE` ends its own frame successfully, the intermediate frame that called it then reverts, the outer call catches that and returns | code `0xef0100 \|\| D` | sweep stays applied; receipt status 1 |
| 4 | two SETSELFDELEGATE in one tx (D2, then D3), both succeed | same, two sub-calls | code `0xef0101 \|\| D3` (last pending wins) | each execution that records a new indicator charges 100 + 9000; recording the same indicator again charges 100 only |
| 5 | account without a delegation indicator | a regular contract executes `0xA7` | code unchanged | exceptional halt of that frame |
| 6 | wallet rule (EIPs PR 12884), not consensus | wallet asked to `SETSELFDELEGATE(D2)` where `D2` authorizes sweeps only by `ecrecover` of the one-time key | wallet refuses to build the transaction | consensus would accept it; with EIP-8151 active the funds could lock, so this case belongs in wallet test suites, not in client state tests |

Questions for the authors before any PR: is `assets/eip-7851/` wanted at all, or should these go to execution-spec-tests directly; and should case 6 be listed as an informative wallet case.
