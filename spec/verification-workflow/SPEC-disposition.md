# Spec: disposition (step 5b, evidence, gaps and result) — V1

Status: **draft, not approved** (2026-12-27).
Module map: [capability-map.md](capability-map.md).

## Objective

Turn run evidence into one result for the pull request commit: **READY**, **NOT READY** or **INDETERMINATE**, with the
evidence and the gaps behind it (D13).

## Today (checked in code)

`backend/core/pr-assurance.ts` decides from a policy snapshot's rules and their named checks, not from a frozen set.
Part 2 needs an adapter from frozen obligations to those same states and rules.

## From tests to one state per obligation

Only tests in the approved plan count. The first row that applies wins.

| What happened to the obligation's tests | State |
|---|---|
| Any failed at its check | VIOLATED |
| Otherwise, any could not run (setup, timeout, skipped, environment not confirmed, **or missing from the evidence**) | NOT_ASSESSED |
| Otherwise, the tests do not check all of it (no test, or only part) | INSUFFICIENT |
| All passed and check all of it | SUPPORTED |

- A test "checks all of it" when coverage said so for one test, or when the Author confirmed in the approved plan that
  several partial tests together do.
- A plan line marked **Update** has one of two modes. **Extend** (default: the test checks only part): the existing test
  still runs and its failure counts. **Replace** (the Author says the assertion is outdated, with a reason): the old
  version is not evidence, so an outdated assertion does not produce VIOLATED.

## A test that is itself wrong

A test can fail at its check because the test expects the wrong thing. Repair refuses it, and a later pass does not
erase a failure, so there is a separate way out: the Author records a **challenge** with the reason, and a Policy
Authority decides it. An accepted challenge removes that observation from the result for that obligation and keeps it
visible. It never makes anything READY by itself: a fresh run of a corrected, approved test is needed.

## From states to the result (existing rules, first match wins)

1. Any **critical** obligation NOT_ASSESSED → INDETERMINATE.
2. Any VIOLATED → NOT READY.
3. Any INSUFFICIENT → NOT READY.
4. All SUPPORTED → READY.
5. Anything else → INDETERMINATE.

And before all of these: an accepted obligation with no policy → INDETERMINATE (D7, D8).

**Severity** comes from the policy the obligation is linked to, never from a model; with several policies, the highest.
The policy files carry it (`critical`, `high`) and the policy check stores it since schema 14. A round from before that has
none (rounds 1 and 2 of VP-184), so it cannot give a result: the policy check has to run once more.

## Rules

- A later passing run does not erase an earlier counterexample for the same commit and obligation (AGENTS.md).
- A new commit, a new frozen set or a changed plan makes the result **stale**. It stays readable; it is not deleted.
- A trial never gives a result (D23).
- A queued, running, failed or cancelled run has no result.
- Damaged or missing stored evidence means no pass, never a guess.
- A failing test outside the obligations (a suggested suite or the team's own tests) is a warning (D21).

## What people see

- One page: the result, each obligation with its state, the test, what was expected and received, and the gaps.
- A downloadable report with the commits and digests.
- A notice to the Author and the Policy Authorities.
- On the pull request: a commit status and one comment, only when GitHub writing is switched on (off by default).

## Data and interfaces

- New tables: `verification_results` (run, disposition, reason, rules version) and `verification_result_items`
  (obligation, state, tests, reason). Append only.
- `GET /api/frozen-sets/:setId/results`, `GET /api/verification-results/:id/report`.

## Boundaries

- Never: a model deciding or wording a disposition; a result from unapproved tests; a client route that uploads or
  completes evidence.

## Success criteria

1. Table-driven tests cover every state and every result rule.
2. On VP-184, a failing self-approval test gives NOT READY naming that obligation.
3. An obligation with only a partial test is INSUFFICIENT.
4. A new commit shows the old result as stale.

## Open question

**Q3. PR assurance already writes a commit status called "Qivvera" on the developer's pull request.** a) The new flow
writes its own, "Qivvera verification", while both exist (recommended: the demo keeps working). b) The new flow takes
over "Qivvera" and PR assurance stops writing it.
