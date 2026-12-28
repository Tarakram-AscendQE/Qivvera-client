# Spec: Test coverage (module `test-coverage`) — V1

Status: **built 2026-12-27, started on the user's instruction.** The user has not reviewed this text yet, and it has not been run
on real data or with a real model.
Module of [capability-map.md](capability-map.md). Depends on `policy-mapping` and `test-sources`.

## Objective

After the policy check, the Author sees, for every accepted obligation, whether a **test script** and a **test case**
already check it: **covered**, **needs an update**, **missing** or **not checked**, with the place and the reason. The
check only reads. It runs no test, writes nothing to any repository and gives no READY / NOT READY.

Example, VP-184: "Only a Finance Approver may approve a bank-detail change" (`POST /api/bank-change-requests/:id/approve`).

| | What Qivvera shows |
|---|---|
| Test script | **Needs an update.** `tests/api/bank-change.spec.ts`, "approves a change", lines 20–31: calls the endpoint but never tries a user who is not a Finance Approver. |
| Test case | **Not checked.** The application has no Xray connection. |

## When it can start

The Author on the application clicks **Check test coverage**, after the latest verification round was submitted:

- round **PASSED**: a normal check;
- round **STOPPED** (an obligation has no policy): only as a **trial** (D8, D23). The screen asks for it explicitly and
  labels everything "trial". It never clears INDETERMINATE.

A new verification round makes the earlier coverage check out of date; it stays readable.

## Rules

1. **A shared Jira key or endpoint only makes a test a candidate.** Obligations cite few stories, so one story spans
   many obligations. "Covered" needs the test to assert this obligation.
2. **The Test Coverage Analyst only proposes** (D25). Code checks every test it names and every quote: the quote must
   be copied exactly from that test's own lines, or from that Xray test's text. An answer that fails the check is
   dropped and counted. The Author confirms by approving the plan (D5).
3. **"Missing" needs a complete read.** If the repository or Xray could not be read, was cut short, or was too large for
   the analyst to see every test, the status is **not checked**, with the reason.
4. **Script and case have separate statuses.** Step 6 creates them separately.
5. **A skipped test never covers.** `skip`, `fixme` and `fail` tests give "needs an update".
6. **Keys match exactly:** VP-1 does not match VP-17.
7. **A snapshot is stored:** automation commit, file, test title, lines, modifier and quote; Xray key and its updated
   time and quote. Later changes to either source do not change a stored check.
8. **Without AI** (box not ticked) code lists the candidates and says "not confirmed". It never says covered or missing.

## How it works

1. Node checks role and state, records the check and the AI confirmation, and asks the agents service once.
2. The agents service reads the automation repository **at its default branch head, through the GitHub API**, parses it
   with the same parser as the automation graph, and records the commit. It reads the source directly rather than the
   graph, so it never depends on an index that is old or was never run. The graph stays for the Test Writer (step 6).
3. Node sends the Xray tests from the `rag_xray_tests` index in the request, with the state of the last Xray index run.
4. Code finds candidates: a test naming an Xray key that is linked to the obligation's Jira key, a test naming that Jira
   key, or a test calling one of the obligation's endpoints (directly or through a helper it calls).
5. With AI: the analyst (one call per batch of obligations, no tools, no retry) gets the obligations, every test
   script and every Xray test when they fit, else only the candidates. It answers per obligation and test: COVERS,
   PARTIAL or CONFLICT (the test contradicts the obligation), with a quote and a reason. A CONFLICT also quotes the
   text it contradicts; a test script's conflict becomes a question to the Author (D30, [SPEC-disposition.md](SPEC-disposition.md)).
6. The service saves once, or fails the check with a code. A check with no answer for 60 minutes is timed out.

Statuses, per obligation and per source:

| Status | When |
|---|---|
| `COVERED` | At least one checked COVERS answer on a test that runs as written |
| `NEEDS_UPDATE` | Otherwise, at least one checked COVERS, PARTIAL or CONFLICT answer |
| `MISSING` | Otherwise, and the analyst saw every test of a completely read source |
| `NOT_CONFIRMED` | No AI: code's candidates are listed |
| `NOT_CHECKED` | The source could not be read completely, or the analyst could not see every test |

## Consent

A new box for each check, not ticked: "Send the accepted obligations with their policies' text, the test code of the
automation repository and the Xray test cases to `<model>` (the application's OpenRouter key) to judge coverage and to find
tests that disagree." Test code may hold anything its authors wrote into it, so the screen says so. The policy-check box does not cover this.

## Data and interfaces

- Schema 13 (additive): `coverage_checks` (RUNNING → DONE | FAILED, one open per frozen set) and `coverage_items`
  (one per obligation: two statuses, reasons, matches as JSON). Rows are never changed or deleted after the check ends.
- `POST /api/frozen-sets/:setId/coverage` `{requestKey, roundId, aiConfirmed, trial}`; `GET` the same path.
- Internal: `/internal/coverage-checks/:checkId/save` and `/fail`. Node checks every rule again on save.
- Agents: `POST /v1/coverage-checks/:checkId/run`.
- Notices to the starter: coverage ready, coverage failed.

## Boundaries

- Always: tenant from the session or the service call, never the body from a browser; a cross-tenant negative test for
  every new route; tokens and keys only in request scope.
- Never: write to a repository or Xray, run a test, give a disposition, retry a model call.

## Success criteria

- [ ] An obligation with a test that asserts it shows covered, with file, lines and quote.
- [ ] A test that only shares the endpoint or key does not show covered.
- [ ] Unread or partly read sources show "not checked", never "missing".
- [ ] A made-up test or quote in a model answer changes nothing.
- [ ] From a STOPPED round, only a labelled trial can start.
- [ ] Run by hand on VP-184 and reviewed by the user.

## Out of scope (deferred)

UI tests (D15), matching by embedding search, running any test, editing coverage by hand (the Author does that on the
plan, step 4).

## Found by a dry run on the real automation repository (2026-12-27)

The parser and the matching rules were run over `prcheck-live/prcheck-verifiers` with VP-184's 24 accepted obligations
and no model. Nothing in the repository was installed or run.

- **Fixed:** no candidate was found for any obligation, because the tests call their own client
  (`vp.call(user, 'POST', path)`). A method and path passed as arguments are now read; 22 of 24 have candidates.
- **Fixed:** a repository that was read completely but has no recognised test is NOT_CHECKED, never MISSING.
- **Open:** a test that skips itself on a condition inside its body (`test.skip(condition)`) can be shown as covering,
  although it may not run. The run step records it as not assessed.
- **Fixed:** the banner of a finished check is green only when every script is covered, it is not a trial and it is not
  older than the latest policy check.
- **To add:** where a linked policy rule names a check, use it as a reason for a candidate.

