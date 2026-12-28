# Spec: disposition (step 5b, the result) — V1

Status: the user approved on 2026-12-28 the three results, their rules and the name "Qivvera verification"; built. **What happens when a
test and its obligation disagree is decided in direction only** (Q6, the user, 2026-12-28: as in myGenie, the agent finds it and asks a
person). Its details below are proposed, not approved, and not built: only the pure rule that reads the answer exists.
Module map: [capability-map.md](capability-map.md). Decisions D5, D7, D8, D13, D16, D20, D21, D23.

## Objective

Turn the evidence of a completed test run into one result for the pull request's commit, **READY**, **NOT READY** or
**INDETERMINATE**, with the evidence and the gaps behind it. Code decides it. No model decides or words any of it.

READY means: at this commit, every accepted obligation has a policy and approved tests that check all of it, and they passed. It
is not a release approval.

## Today (checked in code)

`backend/core/pr-assurance.ts` decides from a policy snapshot's rules and their named checks, not from a frozen set. This module
applies the same states and rules (D13) to the plan and the runs of a frozen set. That file does not change.

## When there is a result

- Only when a run is **Completed**: a waiting, running, failed, timed-out or cancelled run has none.
- Never for a **trial** (D23). The page then says how many obligations have no policy and that the change stays INDETERMINATE.
- It is made in the same step that stores the run's evidence, and stored once with its digest. It never changes.

## From tests to one state per obligation

Only the approved plan's tests count, for the obligation the plan names them for. The first row that applies wins.

| What happened | State |
|---|---|
| One of its tests failed at its check, in this run **or in an earlier one** (below) | VIOLATED |
| One of its tests could not run: it did not reach its check, was skipped or is missing, or the run does not count (the right commit was not confirmed) | NOT_ASSESSED |
| Its tests do not check all of it: none exists or none is meant to run, only a part is checked, the plan replaces an outdated test, or a test was found to be wrong | INSUFFICIENT |
| All its tests passed, and they check all of it | SUPPORTED |

"Check all of it" means a **Run** line of the plan with a passed test judged to check all of it, or with several the Author confirmed
together. The line's name alone is not enough. An **Update** line in extend mode still runs, so its failure counts, and its pass is
INSUFFICIENT. A test marked skip, or on a **replace** line, was never asked for by that line: that is INSUFFICIENT, not a test that
could not run, also when the same test ran for another obligation.

### An earlier failure still counts

A later pass does not erase a failure (AGENTS.md). Every result reads **all** completed runs of the frozen set that are not trials
(the set is for one commit), each with the plan it ran. A test's failure counts for an obligation when the test was planned for it in
that run, **or** is planned for it now (recognised by its title, which a plan requires to be unique). So the obligation stays
VIOLATED also when:

- the test passes now;
- the Author has since dropped the test from the plan, or marked it as outdated;
- the test was changed in the automation repository;
- the test ran only as a suggested one when it failed, and was planned for the obligation afterwards.

Otherwise anyone could turn NOT READY into READY by running again or by changing the plan. The way out is an answered conflict (below), or a
new commit of the application. Failures of a trial do not count (D23: trial results do not carry over); they stay visible under Test
runs.

If the evidence or the plan of an earlier completed run is damaged or missing, the result cannot be READY.

**A result that cannot be made never costs the evidence.** The run still ends as Completed with its evidence stored, there is no
result, and the page says why.

## When a test and its obligation disagree (direction decided, details proposed)

A test can fail because it expects the wrong thing. Example: it approves a request that was already decided and expects 403
`SELF_APPROVAL_NOT_ALLOWED`; the frozen obligation says such a request is refused with `ALREADY_DECIDED`.

The reference is myGenie: its repository intelligence agent (`repo_intelligence_agent.py`, REVIEW TRIGGERS) compares the test case with
the API description and the code, stops at a conflict and asks one question with choices; the answer is kept and followed by every later
step. Its repair agent (`repair_agent.py`) changes what a test checks only after such an answer, with the requirement's text quoted.

1. **The agent finds it.** No new agent: the Test Coverage Analyst gets one more answer beside COVERS and PARTIAL: **CONFLICT**. It
   quotes the test's line and the obligation's or policy's text. Code checks that both quotes are exact; if not, it is dropped.
   - Before a run: with every coverage check, so that a wrong test is found before it runs.
   - After a test failed at its check: an Author asks about that one test, with the usual AI confirmation. Nothing is asked by itself.
2. **The Author is asked**, on the plan's page or beside the failed test: one question for each conflict, both texts side by side, what
   the application answered if it ran, and the choices, with the recommended one and why:
   - **The test is wrong**: it must be changed to check what the obligation says.
   - **The test is right, the obligation is wrong**: the frozen set needs a new version (`set-revision`).
   - **They do not disagree**: the test stays as it is.
   A plan with an unanswered conflict cannot be approved.
3. **The work follows the answer.** "The test is wrong" puts the test on a replace line of the plan. That test, **as it is at that
   automation commit**, no longer counts for that obligation: neither its failures nor its passes, in any run. A new result is stored
   beside the old one. The obligation is then at best INSUFFICIENT, so an answer alone never leads to READY: that needs the changed
   test, a new coverage check, an approved plan and a new run.

What differs from myGenie, and why:

- There, an answer takes precedence over the test case. Here it never changes an obligation or a policy: the set is frozen and approved.
- There, a free answer is possible. Here the choices are fixed; the Author may add a reason. Code must know what the answer means.
- An Author cannot set a failure aside alone: without a conflict that the agent found and code checked, the failure stays. So one Author
  is enough, and a second person is not needed.

The failed observation, the two texts, the question, the answer and who gave it stay visible in every later result.

## From states to the result (the existing rules, first match wins)

0. An obligation without a policy → INDETERMINATE (cannot happen outside a trial; kept so that it fails closed).
1. A **critical** obligation is NOT_ASSESSED → INDETERMINATE.
2. Any VIOLATED → NOT READY.
3. Any INSUFFICIENT → NOT READY.
4. All SUPPORTED, and no earlier evidence is damaged → READY.
5. Anything else → INDETERMINATE.

**Severity** comes from the policies the obligation is linked to, never from a model; the highest counts. An obligation is critical
unless every one of its policies says `low`, `medium` or `high`: no severity, an unknown word, or a policy check from before
schema 14 counts as critical, and the page says so. (This replaces the note of 2026-12-28 that such a policy check can give no
result: counting it as critical is the strict reading and leaves nobody stuck.)

## Out of date

Worked out when it is read, never stored: a newer commit of the pull request, a newer policy check or coverage check, or a newer
version of the plan. The result stays readable, with the reason. Another result for the same commit also takes its place, and so
does a newer completed run no result could be made from: an old READY must not stand while newer evidence is waiting.

## What people see

- A **Result** section under Test runs, for every role: the result in words, for which commit; what decided it; then each obligation
  with its state, its policies, its tests and what each found. What blocks READY comes first.
- What to do next, by state (fix the application, repair or write a test, run again, ask whether the test is wrong).
- Warnings: suggested tests that did not pass (D21). They never decide.
- Earlier results, and a download of the exact stored record with its digest.
- A notice to the Authors and Policy Authorities when there is a result, one for each person, instead of the notice that the run
  ended. With conflicts: one when a question waits for the Authors.
- For a completed run from before schema 16: there is no result, run the tests again.

## On the pull request (off by default)

With `QIVVERA_VERIFICATION_GITHUB_WRITE=true`, each new result sets a commit status **"Qivvera verification"** on the exact commit
(success only for READY, and never when the result is already out of date) and keeps one comment of its own up to date. Only the
request that ended the run writes. A run whose result could not be made sets an error, so an earlier success does not stand. PR assurance's "Qivvera" status is not touched. It needs
Commit statuses and Pull requests: read and write on the development repository's token. A failure is shown and logged, never
repeated automatically, and never changes the result.

## Data and interfaces

Schema 16 (results) and, once approved, 17 (conflicts), additive. Everything is written once; triggers refuse changes and deletion.

| Table | Holds |
|---|---|
| `verification_results` | frozen set, number, the completed run it was made from, disposition, canonical body, digest |
| `test_conflicts` | the coverage check or run it was found in, obligation, test, automation commit, both quotes, why, the model |
| `test_conflict_answers` | the choice, reason, who, when |

The body holds everything the result rests on: the plan's pins, version, digest and approval, the run, the evidence's SHA-256, the
rules version, every obligation with its state, tests and failures, the answered conflicts that counted, and the warnings.

- `GET /api/frozen-sets/:setId/results`, `GET /api/verification-results/:resultId`, `GET /api/verification-results/:resultId/export`
- `POST /api/verification-results/:resultId/conflict-checks` `{requestKey, obligationId, runId, path, line, aiConfirmed}`
- `POST /api/test-conflicts/:conflictId/answer` `{answer, reason}`

## Boundaries

- Always: tenant from the session; a cross-tenant negative test on every route; reading writes nothing and calls nobody.
- Never: a model deciding or wording a result; a result from unapproved tests; a route that takes a result, state or evidence from a
  client; editing or deleting a result; a waiver (setting an obligation aside is `set-revision`).

## Success criteria

1. Table-driven tests cover every state and every rule, including the orders in which they win.
2. Running again or changing the plan never turns a failure into READY. After a failure, READY needs an Author's answer to a
   checked conflict, then a new automation commit, coverage check, approved plan and run.
3. An obligation with only a partial test is INSUFFICIENT.
4. A newer commit, coverage check or plan shows the result as out of date. (A newer policy check would too, but a policy check that
   passed cannot be started again, and only a passed one leads to a result.)
5. A conflict whose quotes are not exact is dropped, and without a conflict nobody can set a failure aside.
6. A result that cannot be made leaves the run ended and its evidence stored.
7. On VP-184, once every obligation has a policy or is set aside, a failing self-approval test gives NOT READY naming that obligation.

## Out of scope (deferred)

- Setting an obligation aside (`set-revision`). A new version of a set must carry the failures found for the same commit.
- A result for a new frozen set of the same commit does not read the runs of the older set; `set-revision` decides how they carry over.

## Decided

**Q6** (the user, 2026-12-28): when the data disagree, the agent identifies it and a person clarifies what to follow, as in myGenie; the
work then changes accordingly. This replaces the draft in which an Author raised a challenge and a second person decided it.

**Q3** (the user, 2026-12-28): the new flow writes its own status, "Qivvera verification", beside PR assurance's "Qivvera".
