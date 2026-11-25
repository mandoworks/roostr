# Judge rubric

Every panel review scores the same dimensions on the same anchors. A score without evidence is invalid. Findings and scores are separate: a finding is a defect, a score is the dimension's overall state.

## Scoring

0 to 4 per dimension.

| Score | Anchor |
|---|---|
| 4 | Holds under the stated checks; no P0/P1; minor P2 only |
| 3 | Sound, one P1 or a few P2, no P0 |
| 2 | Works but fragile: a P1 that will bite in normal use, or several P2 |
| 1 | Unreliable: two or more P1, or a P0 with a narrow workaround |
| 0 | Broken or unsafe in the main path; P0 with no workaround |

A P0 caps the dimension at 1. Two P1 in one dimension cap it at 2. Severity is about consequence, not frequency:

- **P0**: data loss/corruption, auth bypass, secret leak, wrong public number, unrecoverable workflow.
- **P1**: broken main-path UX, lost work, misleading data, deploy or recovery failure with effort.
- **P2**: friction, missing test, poor copy, minor drift.

## Dimensions and weights

Weights apply to the panel aggregate, not to a single judge's total.

| Dimension | Weight | What it measures |
|---|---|---|
| Data correctness | 25% | Aggregation, intervals, folds, de-duplication, provenance, scoping |
| Security and privacy | 20% | Auth, CSRF, passkey, ingest signature, traversal, exposure, secrets |
| Reliability and ops | 20% | Deploy, units, DB, retention, recovery, logs, failure handling |
| UX and accessibility | 15% | Layout, card mode, click paths, empty/error states, keyboard, contrast |
| Verification quality | 10% | Tests that prove the claim, CI coverage, no mocked-away contracts |
| Clarity and docs | 10% | Contract/docs match code, operator path is legible |

Aggregate = sum(score × weight). Below 2.5 overall is a failed review.

## Required output

1. One-line verdict and aggregate table with each dimension, score and anchor reason.
2. Findings, sorted P0 then P1 then P2. Each: title, severity, file:line, consequence, fix, check that proves it.
3. Up to three strengths that should not regress.
4. The single worst thing and the one check that proves a fix.
5. Unknowns the panel could not verify, marked as unknown rather than assumed.

## Rules

- Cite file:line for every finding. Quote a line when short.
- No finding may rest only on naming or taste.
- A test that mocks the exact contract under review does not count as verification; say so.
- Public numbers get double scrutiny: a wrong rate outranks a slow page.
- A finding that cannot be reproduced or reasoned from code is dropped, not softened.
- The reviewer may not edit code or restart services.
