# Hegota / EIP-8483 checklist

Sirius (@siriusthemaster), 26 Dec 2026. Local working checklist for reading EIP-8483 registration queue results on Hegota devnets. Informative only; the EIP text and the consensus spec are normative.

Scope: the EIP-8483 validator and builder registration queue contracts on the execution layer (EL), and how the consensus layer (CL) processes the requests those queues emit.

## EL queue acceptance is not CL semantic validity

Rule, from ignacio (jsign) in the EIP-8483 status/progress thread on the Eth R&D Discord, 25 Dec 2026 16:51 CET, in reply to Sirius:

> EL queue acceptance and CL request processing aren't meant to match 1:1 on semantic checks like self-consolidations or all-zero keys as i mentioned before. The CL just ignores invalid requests rather than rejecting the block.

Checklist items:

1. **Do not require a 1:1 match between EL queue acceptance and CL processing for semantic checks.** A request that the EL queue contract accepts and later dequeues can still be ignored by the CL. That is intended behaviour, not a mismatch.
2. **Do not report an intentionally ignored request on the CL as a bug.** When the CL ignores an invalid request (for example a self-consolidation or an all-zero key) and does not reject the block, record it as expected CL behaviour.
3. **Separate the two layers when reading a failing vector.** First state what the EL queue did (accepted, reverted, dequeued). Then state what the CL did (applied, ignored). Only a disagreement with the rule of its own layer counts as a finding.
4. **A block that contains an ignored request is still valid.** The CL ignoring a request is not a block rejection, so a test that expects the block to be rejected for that reason is checking the wrong thing.
5. **Boundary cases named so far:** `test_validator_consolidations[case_self_consolidation]`, `test_validator_consolidations[case_all_zeros]`, and `test_gas_boundary_consolidation_and_second_leaf[builder_leaf_2]` (2 requests), from the 23 Dec 2026 check against consensus-specs master. Re-read each against the pinned consensus-specs release before calling any of them a bug.

## What this rule does not cover

- It does not excuse EL queue bugs: wrong acceptance, wrong revert, wrong record encoding, or wrong dequeue on the EL are still EL findings.
- It does not excuse a CL that applies a request the spec says to ignore, or that rejects a block because of a request the spec says to ignore.
- It does not change which consensus-specs or tests release is pinned for a devnet.
