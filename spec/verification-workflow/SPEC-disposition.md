# Spec: disposition (step 5b, the result) — V1

Status: the user approved on 2026-12-28 the three results, their rules and the name "Qivvera verification"; built. **The challenge
is not approved yet**: who confirms that a test is wrong is Q6 below. Only the pure rule that reads an accepted challenge exists; there
is no table, route or screen, so none can be made before the answer.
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

Otherwise anyone could turn NOT READY into READY by running again or by changing the plan. The way out is a challenge, or a new
commit of the application. Failures of a trial do not count (D23: trial results do not carry over); they stay visible under Test
runs.

If the evidence or the plan of an earlier completed run is damaged or missing, the result cannot be READY.

**A result that cannot be made never costs the evidence.** The run still ends as Completed with its evidence stored, there is no
result, and the page says why.

## A test that is itself wrong: the challenge (not approved yet, Q6)

A test can fail because it expects the wrong thing.

1. An **Author** challenges one failed test of one obligation, with a reason.
2. **A second person** (Q6), never the one who raised it, accepts or declines it, with a reason.
3. Accepted: that test, **as it is at that automation commit**, no longer counts for that obligation: neither its failures nor its
   passes, in any run. A new result is stored beside the old one, worked out from the latest completed run and everything before it,
   whichever result the challenge was raised on. The obligation is then at best INSUFFICIENT, so a challenge alone never leads to
   READY.
4. READY needs a new commit in the automation repository, a new coverage check, an approved plan and a new run. Qivvera cannot prove
   that the commit corrected this very test, so every later result shows the accepted challenge and who accepted it.

The failed observation, the challenge and the decision stay visible in every later result. One open challenge at a time for the same
test and obligation; after a decline a new one can be raised.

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
- What to do next, by state (fix the application, repair or write a test, run again, challenge).
- Warnings: suggested tests that did not pass (D21). They never decide.
- Earlier results, and a download of the exact stored record with its digest.
- A notice to the Authors and Policy Authorities when there is a result, one for each person, instead of the notice that the run
  ended. With the challenge: one when it waits for a decision and one when it is decided.
- For a completed run from before schema 16: there is no result, run the tests again.

## On the pull request (off by default)

With `QIVVERA_VERIFICATION_GITHUB_WRITE=true`, each new result sets a commit status **"Qivvera verification"** on the exact commit
(success only for READY, and never when the result is already out of date) and keeps one comment of its own up to date. Only the
request that ended the run writes. A run whose result could not be made sets an error, so an earlier success does not stand. PR assurance's "Qivvera" status is not touched. It needs
Commit statuses and Pull requests: read and write on the development repository's token. A failure is shown and logged, never
repeated automatically, and never changes the result.

## Data and interfaces

Schema 16 (results) and, once approved, 17 (challenges), additive. Everything is written once; triggers refuse changes and deletion.

| Table | Holds |
|---|---|
| `verification_results` | frozen set, number, the completed run it was made from, disposition, canonical body, digest |
| `verification_challenges` | the result, run, obligation and test it is about, automation commit, reason, who, when |
| `verification_challenge_decisions` | accepted or declined, reason, who, when |

The body holds everything the result rests on: the plan's pins, version, digest and approval, the run, the evidence's SHA-256, the
rules version, every obligation with its state, tests and failures, the challenges that counted, and the warnings.

- `GET /api/frozen-sets/:setId/results`, `GET /api/verification-results/:resultId`, `GET /api/verification-results/:resultId/export`
- `POST /api/verification-results/:resultId/challenges` `{requestKey, obligationId, runId, path, line, reason}`
- `POST /api/verification-challenges/:challengeId/decision` `{decision, reason}`

## Boundaries

- Always: tenant from the session; a cross-tenant negative test on every route; reading writes nothing and calls nobody.
- Never: a model deciding or wording a result; a result from unapproved tests; a route that takes a result, state or evidence from a
  client; editing or deleting a result; a waiver (setting an obligation aside is `set-revision`).

## Success criteria

1. Table-driven tests cover every state and every rule, including the orders in which they win.
2. Running again or changing the plan never turns a failure into READY. After a failure, READY needs a second person's acceptance of a
   challenge, then a new automation commit, coverage check, approved plan and run.
3. An obligation with only a partial test is INSUFFICIENT.
4. A newer commit, coverage check or plan shows the result as out of date. (A newer policy check would too, but a policy check that
   passed cannot be started again, and only a passed one leads to a result.)
5. The person who raised a challenge cannot decide it.
6. A result that cannot be made leaves the run ended and its evidence stored.
7. On VP-184, once every obligation has a policy or is set aside, a failing self-approval test gives NOT READY naming that obligation.

## Out of scope (deferred)

- Setting an obligation aside (`set-revision`). A new version of a set must carry the failures found for the same commit.
- A result for a new frozen set of the same commit does not read the runs of the older set; `set-revision` decides how they carry over.

## Open question

**Q6. A test failed, and the Author says the test itself is wrong. Who confirms that?** Example: the test expects error 403, the
application correctly answers 409. a) A second Author (recommended: D5 says Authors judge tests, because Policy Authorities do not
have the testing knowledge). An application with one Author then needs another before a challenge can be accepted. b) A Policy
Authority, because the question is what the rule requires.

## Decided

**Q3** (the user, 2026-12-28): the new flow writes its own status, "Qivvera verification", beside PR assurance's "Qivvera".
