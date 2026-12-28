# Verification workflow: what is built

For: the product owner and whoever deploys Qivvera.
Spec: [SPEC-policy-mapping.md](../spec/verification-workflow/SPEC-policy-mapping.md). The whole flow and what comes
later: [capability-map.md](../spec/verification-workflow/capability-map.md).

Status (2026-12-28): **the policy check (step 1), test sources (step 2), test coverage (step 3), the verification plan
(step 4), test runs (step 5) and the result (step 6) are built** on `feat/verification-workflow`. They are not merged or
deployed. Neither the plan, a test run nor a result has been tried on real data. The check for a test that disagrees with its
obligation has not been tried with a real model. Not built: setting an obligation aside, a new version of a frozen set, and
writing or repairing tests.

## What the policy check does

After an obligation set is frozen, it checks that every accepted obligation rests on a **real** policy, one written in
the application's policies repository.

- Every obligation has a confirmed policy link: the round **passes**.
- Any obligation has none: the round **stops**. The screen says "Indeterminate: no policy", and Qivvera suggests a
  policy with text you can copy to the policy owner.

Qivvera never writes to the policies repository. A suggestion is not a policy and never counts towards a result.

## Who does what

| Who | Can do |
|---|---|
| Author | Start verification, confirm or remove links, add a link by hand, submit, Check again |
| Policy Authority | Read every round, copy suggestion text; is told when a round stops |
| Viewer | Read every round and copy suggestion text |

A person needs one of these roles on the application. An archived application can still be read, but not verified.

## Using it

Open the frozen set's page. The **Verification** section is under the integrity panel.

1. **Start verification.** Tick the AI box if the accepted obligations and the policy texts may be sent to the named
   model. It starts unticked every time. Without it, nothing is sent to a model and you make the links yourself.
2. **Wait.** The page refreshes while the round runs. A notice says when the links are ready.
3. **Decide.** Each obligation sits beside the policy rule proposed for it. Choose Confirm or Remove for every
   proposed link. **Add policy** searches the policies read for this round. The bar at the foot of the window shows how
   many are decided, and **Next to decide** takes you to the next one. Nothing is chosen for you, and **Submit** stays
   off until every link is decided.
4. **Submit.** The round passes or stops.
5. **If it stopped:** send the suggested text to the policy owner. Once the policy is in the repository, press
   **Check again**. Links you confirmed before come back marked "Unchanged since round N", for you to decide again.

Earlier rounds stay on the page, read-only. Nothing in a finished round changes.

## Notices

| Notice | Who gets it |
|---|---|
| The links are ready to decide | The Author who started the round |
| The round stopped: obligations have no policy | Every Author and Policy Authority on the application |
| The round failed | The Author who started the round |

A round that passes sends no notice. Neither does a failure shown the moment you press Start or Check again
(`POLICY_COMMIT_UNKNOWN`, `AGENTS_UNAVAILABLE`): you are already looking at it. A round that times out is recorded as
failed, with its notice, only when Check again is used or a late answer arrives.

## Things to know

- **Which policies are read.** Round 1 reads the policies at the commit the frozen set recorded. Check again reads the
  head of the policies repository's default branch.
- **One round at a time** per frozen set. A round that has had no answer for 60 minutes counts as timed out, and Check
  again is offered.
- **A failed round saves no links.** The reason is shown; see the table below.
- **After a freeze there is no new version** of the obligations for that commit. The ways forward are Check again, once
  the policy exists, or a new pull request commit.
- **Not yet tried with a real model.** The tests use a stand-in for the AI, so the quality of its proposals and
  suggestions has not been judged.
- **Limits:** 499 policy files and 500 policy obligations in the repository, 256 KB per policy file, and the model
  may propose 5 links per obligation. Obligations go to the model in batches of at most 30, one call each, never repeated.

## Switching it on (deployment)

The policy check is part of the obligation workflow ([obligation-workflow.md](obligation-workflow.md)) and needs the
agents service.

| Where | Setting |
|---|---|
| Backend | `QIVVERA_OBLIGATION_WORKFLOW_ENABLED=true`, `QIVVERA_CREDENTIAL_KEY`, `QIVVERA_AGENTS_URL`, `QIVVERA_AGENTS_SERVICE_TOKEN` |
| Agents service | `QIVVERA_BACKEND_URL`, `QIVVERA_AGENTS_SERVICE_TOKEN` (the same value), `QIVVERA_EXTERNAL_AI_ENABLED=true` to allow the model |

Without an agents service, verification cannot start. With external AI off, a round started without the AI box still
runs; one started with it fails with `EXTERNAL_AI_DISABLED`.

### Database: schema 11 goes out with this build

The obligation-workflow add-on moves to **version 11** (new tables and three kinds of notice; no existing table's rows
change).

1. Back up the database.
2. Run `npm --prefix backend run migrate`.
3. As the database owner, apply `backend/server/evaluation/permissions.sql` once for each tenant schema, as its header
   says (set the schema first, and put your web login's name in place of `qivvera_web`). It gives that login its rights
   on the new tables.
4. Deploy the backend and the agents service **together**.

- This build answers 503 `TENANT_SCHEMA_OUT_OF_DATE` for a tenant that has not been migrated, even with the feature
  switched off.
- A build from before schema 11 refuses a migrated database. Rolling the application back does not roll the database
  back.
- An older agents service has no verification route, so every round fails with `AGENTS_UNAVAILABLE`.

## API

The routes exist only when the obligation workflow is on. They use the same session, CSRF and origin rules as the rest
of Qivvera. The tenant and the person come from the session only; another tenant's id answers 404.

| Method and path | Body | Answer |
|---|---|---|
| `GET /api/frozen-sets/:setId/verification` | — | Every round, and what this person may do. Any role |
| `POST /api/frozen-sets/:setId/verification` | `requestKey`, `digest`, `aiConfirmed` | Starts round 1: 202; 200 for a repeated request key. Author |
| `POST /api/frozen-sets/:setId/verification/check-again` | `requestKey`, `aiConfirmed` | The next round: 202; 200 for a repeated request key. Author |
| `POST /api/policy-mapping-rounds/:roundId/submit` | `requestKey`, `proposalsDigest`, `decisions`, `added` | 200 with the round, saved all or nothing. Author |

`decisions` is a list of `{ proposalId, action }`, where `action` is `CONFIRM` or `REMOVE`. `added` is a list of
`{ obligationId, policyLabel }`.

### Refusals

A refused request saves nothing.

| Code | HTTP | When |
|---|---|---|
| `FORBIDDEN` | 403 | The person has no role, or is not an Author |
| `FROZEN_SET_NOT_FOUND`, `ROUND_NOT_FOUND` | 404 | No such set or round for this tenant |
| `APPLICATION_ARCHIVED` | 409 | Restore the application first |
| `INVALID_FIELD`, `UNKNOWN_FIELD`, `INVALID_INPUT` | 400 | A field is missing, wrongly formed or not expected, or the body is not a JSON object |
| `REQUEST_KEY_REUSED` | 409 | Someone else used this request key |
| `SET_DIGEST_MISMATCH` | 409 | The page showed another set |
| `SET_INTEGRITY_FAILED`, `SET_INCONSISTENT` | 409 | The stored set no longer matches what was frozen |
| `NOTHING_TO_VERIFY` | 409 | No obligation was accepted |
| `ROUND_OPEN` | 409 | A round is still open |
| `VERIFICATION_STARTED` | 409 | Start was used; use Check again |
| `VERIFICATION_NOT_STARTED` | 409 | Check again before any round |
| `VERIFICATION_PASSED` | 409 | Nothing left to check |
| `POLICIES_NOT_CONFIGURED` | 409 | The application has no policies repository |
| `OPENROUTER_NOT_CONFIGURED` | 409 | AI ticked, but the application or set has no model |
| `AGENTS_NOT_CONFIGURED` | 503 | No agents service |
| `CREDENTIAL_KEY_NOT_CONFIGURED` | 503 | No credential key |
| `ROUND_NOT_AWAITING_AUTHOR` | 409 | Submit on a round that is not waiting |
| `ROUND_CHANGED` | 409 | The proposed links are not the ones shown |
| `DECISION_MISSING`, `DECISION_DUPLICATED`, `PROPOSAL_UNKNOWN` | 400 | Each proposed link must be decided exactly once |
| `LINK_ALREADY_PROPOSED`, `LINK_DUPLICATED` | 400 | An added link repeats another |
| `OBLIGATION_UNKNOWN`, `POLICY_LABEL_UNKNOWN` | 400 | An added link names something not in this set or round |

### Why a round failed

The round's `failureCode`, with its sentence on the page.

| Code | Meaning | What to do |
|---|---|---|
| `POLICY_COMMIT_UNKNOWN` | The frozen set recorded no policies commit | Check again (reads the current policies) |
| `AGENTS_UNAVAILABLE` | The agents service could not be reached or refused the request | Check the service, then Check again |
| `ROUND_TIMED_OUT` | No answer for 60 minutes | Check the service, then Check again |
| `EXTERNAL_AI_DISABLED` | AI ticked, but external AI is off | Turn it on, or Check again without AI |
| `POLICIES_READ_FAILED` | GitHub refused or failed the read | Check the policies token and repository |
| `POLICY_FILES_UNREADABLE`, `POLICY_TEXT_INVALID`, `POLICY_OBLIGATION_DUPLICATED`, `POLICY_ID_RESERVED`, `POLICY_SHA_INVALID` | A policy file cannot be used | The policy owner fixes it, then Check again. `POLICY_ID_RESERVED` means a suggestion was pasted without replacing its `SUGGESTED-` id |
| `POLICIES_TOO_LARGE` | Over the size limit | Reduce the policies repository |
| `MODEL_FAILED`, `ANSWER_INVALID` | The model call failed or its answer did not pass the checks | Check again, with or without AI |
| `OBLIGATIONS_INVALID`, `SAVE_REFUSED`, `SAVE_FAILED`, `JOB_FAILED` | The job could not finish or save | Check again; if it repeats, look at the agents service's log |

### Between the two services

The backend calls `POST /v1/policy-mapping-rounds/{roundId}/run` on the agents service. The policies token and, when
confirmed, the model key travel in that request and are never stored or logged there.

The agents service answers on `POST /internal/policy-mapping-rounds/:roundId/save` or
`POST /internal/policy-mapping-rounds/:roundId/fail`, with its service token only. The backend checks every rule again
before saving: for example, each quote must be copied exactly from a policy that was read.

A save or fail that the backend refuses stores nothing. After a refused save the round fails with `SAVE_REFUSED`, and
its sentence names the code:

- the results do not fit the round: `TENANT_MISMATCH`, `ROUND_NOT_RUNNING`, `COMMIT_MISMATCH`, `MODEL_NOT_CONFIRMED`
  (for the first two the job ends without sending a fail, as the round is no longer its to end);
- a link or suggestion breaks a rule: `QUOTE_NOT_EXACT`, `PROPOSAL_DUPLICATED`, `SUGGESTION_DUPLICATED`,
  `SUGGESTION_WITH_LINKS`, `FACT_UNKNOWN`, `OBLIGATION_VERSION_MISMATCH`, or one of the codes in the tables above.

## Testing

| Command | Covers |
|---|---|
| `npm run check` | Types, screens and backend, with PostgreSQL in Docker |
| `npm --prefix backend run test:agents` | The agents service, including a full round against a real backend |
| `npm --prefix backend run test:browser` | Native browser suites, including `verification-browser.py` (needs Node 22 and `.venv-browser`) |

Ten older browser suites fail on steps from before the redesign, so the native browser gate is not green. This module's
suite passes.

## Test sources (step 2)

Qivvera reads the tests it will later match to obligations from two places:

- **Xray** test cases, imported into the search index (needs the application's Xray connection).
- **The automation repository**: its default branch, read with the automation token, never written. The Index panel
  shows it as "Automation code and tests". It records each test's title (with its `test.describe` titles), tags,
  annotations, file and lines, and the repository's helpers. TypeScript and JavaScript only.

Tests marked `skip`, `fixme` or `fail` (their own or their group's) are recorded as such.

It is indexed when an application is registered and from **Index now**, never during Evaluate (P-36). It is stored so
that the filter every agent query uses cannot match it, and a query that names its labels is refused. A query with no
filter at all that returns bare values is not caught by code (the known limit P-30). Indexing sends nothing from the
repository to an AI or embedding provider (the coverage check below can, when the Author ticks its box). It needs the
tenant's Neo4j; without it, or without an automation repository, the source says Skipped and why.

**Deploying:** schema 12 goes out with this build (an older build refuses a schema-12 database).

## Test coverage (step 3)

Spec: [SPEC-test-coverage.md](../spec/verification-workflow/SPEC-test-coverage.md). On the frozen set's page, under
Verification, once the policy check has been submitted.

**Using it**

1. An Author clicks **Check test coverage**. If the policy check stopped (an obligation has no policy), the button says
   **Check coverage as a trial**: the trial gives no result and clears nothing.
2. Tick the box to have the model judge coverage. It sends the accepted obligations, **the automation repository's test
   code as written** and the Xray test cases to the named model. It starts unticked every time. Without it, nothing goes
   to a model: you see the possible tests, and nothing is called covered or missing.
3. Each accepted obligation shows a status for its **test script** and one for its **test case**, with the file, lines
   and an exact quote behind it.

| Status | Means |
|---|---|
| Covered | The model named a test that checks it, and code found its quote in that test |
| Needs an update | A test checks only part of it, the test that checks it is marked skip, fixme or fail, or a test disagrees with it ([below](#when-a-test-and-its-obligation-disagree)) |
| Missing | Every test was read and judged, and none checks it |
| Not confirmed | No AI: these are only possible tests |
| Not checked | Something could not be read or judged; the page says what |

**Things to know**

- A shared Jira key or endpoint only makes a test a candidate. The model decides, and the Author confirms by approving the
  plan (step 4, below).
- The automation repository is read at its default branch head when the check runs; you do not need Index now first.
  Xray test cases come from the last **Index now**.
- At most 500 test files of 512 KB each are read, and about 200,000 characters of code per model call. Beyond that the
  check says "not checked" instead of "missing".
- A new verification round marks earlier checks as made before the latest policy check.

**Deploying:** schema 13 goes out with this build (an older build refuses a schema-13 database). Apply
`backend/server/evaluation/permissions.sql` again for the two new tables. The agents service and the backend must be
updated together.

| Call | What it does |
|---|---|
| `POST /api/frozen-sets/:setId/coverage` `{requestKey, roundId, aiConfirmed, trial}` | Author starts a check (202; 200 for a repeated key) |
| `GET /api/frozen-sets/:setId/coverage` | Every check with its items, for any role on the application |
| `POST /internal/coverage-checks/:checkId/save` and `/fail` | The agents service's result (service token) |

## Verification plan (step 4)

Spec: [SPEC-verification-plan.md](../spec/verification-workflow/SPEC-verification-plan.md). On the frozen set's page, under
Test coverage. The plan says, for each accepted obligation, what will be checked and with which test. Code builds it from
the coverage check; no model writes any of it. **Approving it runs nothing and writes nothing to a repository.**

**Using it**

1. Check test coverage **with AI** first. A check without AI only lists possible tests, so no plan is made from it.
2. An Author clicks **Make the plan**. A plan from a trial check is a trial plan: it gives no result.
3. Read each line, and use **Change this** where you disagree. Every change is saved at once as a new version, with your
   name and reason.
4. Click **Approve version N**. Qivvera reads the latest commits of the pull request and the automation repository from
   GitHub again. If either has moved, or GitHub cannot be read, nothing is approved.

| The line says | Means | You can |
|---|---|---|
| Undecided | No test is planned and nobody has decided what to do, or a question about a test is open. Blocks approval | Add a test, ask for one to be written, or mark a gap |
| Write a new test | No test checks it; one will be written in a later step | Add a test, or mark a gap |
| Update a test | The tests check only part of it, or the one that checks all of it is skipped | Drop or add a test, choose extend or replace, or confirm that they check all of it together |
| Gap | Nothing checks it, and nothing will be written. Does not block approval | Add a test, or ask for one to be written |
| Run existing tests | These tests check it | Drop or add a test |

An obligation with no test and no endpoint starts as a gap, because Qivvera writes API tests only.

**What else blocks approval:** the automation repository has no running test called `V1/qe-runs-head-commit` (without it no
result could count), or a planned test's title is shared by another test or made while the test runs (a result could not be
matched to it).

It is also blocked while a test disagrees with its obligation and no Author has answered, or after an Author said that the
obligation itself is wrong ([below](#when-a-test-and-its-obligation-disagree)).

**Things to know**

- An Author approves; there is no second approver. The page and the record say "approved by the Author", never
  "independent".
- A plan goes **out of date** after a newer policy check, a newer coverage check with AI, or a newer commit. A commit that
  Qivvera has not been told about is found only when someone approves. What to do next:
  - The automation repository moved, or coverage was checked again: check coverage again if asked, then make a new plan.
    Earlier changes are not carried over.
  - The pull request moved: evaluate it again. This frozen set is for the old commit, so it can have no new plan.
- Changing an approved plan makes a new version that needs approval again. Earlier versions are never edited.
- A coverage check made before schema 14 kept no list of the tests it read. Check coverage once more.
- A policy check made before schema 14 did not record which checks the policies name. The plan says so.
- **Suggested tests** are the other tests in the same files. A failure there will be a warning, never the result.

| Notice | Who gets it |
|---|---|
| Plan ready | The application's other Authors |
| Plan out of date | Every Author, when an approval finds that a repository has moved |

| Call | What it does |
|---|---|
| `GET /api/frozen-sets/:setId/plans` | The latest plan, its versions and what this person may do. Any role. Never writes, never calls GitHub |
| `POST /api/frozen-sets/:setId/plans` `{requestKey, coverageCheckId}` | Author makes a plan (201; 200 for a repeated key) |
| `POST /api/plans/:planId/versions` `{requestKey, digest, changes}` | Author changes it: the next version (201; 200 for a repeated key). At most 50 changes |
| `POST /api/plans/:planId/approve` `{digest}` | Author approves exactly that digest (200) |

| Refusal (409) | When |
|---|---|
| `NO_COVERAGE_CHECK`, `TEST_LIST_NOT_RECORDED` | There is no coverage check a plan can be made from |
| `COVERAGE_CHANGED`, `PLAN_CHANGED` | The page showed an older check or version. Reload |
| `PLAN_EXISTS` | This coverage check already has a plan; change that one |
| `PLAN_STALE` | The plan is out of date; the message says why |
| `PLAN_BLOCKED` | Something still blocks approval; the message says what |

**Deploying:** schema 14 goes out with this build (an older build refuses a schema-14 database). Apply
`backend/server/evaluation/permissions.sql` again for the three new tables. The agents service and the backend must be
updated together, because the coverage and policy checks now save more.

## Test runs (step 5)

Spec: [SPEC-test-execution.md](../spec/verification-workflow/SPEC-test-execution.md). On the frozen set's page, under the
plan. A run executes the approved plan's tests in **GitHub Actions**, in the automation repository, against the pull
request's exact commit. Nothing runs on a Qivvera server. A run says what each test did; the result (step 6) says what that adds up to.

**Once per automation repository, before the first run**

1. Put the files from `automation/verification-runner/files/` at the root of that repository, on its **default branch**.
   GitHub only starts a workflow that is there. The files start VendorPay; another application needs its own start step.
2. Give the token registered for the automation repository: Contents read, Actions read and write, Checks read.
3. Check coverage again and make a new plan. Adding the files is a new commit, so every plan made before it is out of date.

**Using it**

1. An Author clicks **Run the tests**. Qivvera reads both latest commits first; if either has moved, nothing starts.
2. The page follows the run by itself. You can leave: the result waits on GitHub and is read when anyone opens the page.
3. **Cancel the run** asks GitHub first. If the results are already there, they are kept.

| The test says | Means |
|---|---|
| Failed at its check | The test reached its check, and the application did not do what was expected |
| Did not reach its check | Set-up failed, time ran out, or another error came first. It says nothing about the rule |
| Missing | The run gave no result for it |
| Skipped | The test skipped itself |
| Passed | Its checks held |

**Things to know**

- If `V1/qe-runs-head-commit` did not pass, or the application changed during the run, **no test of that run counts**. The
  page says so first.
- A failure stays in sight after a later pass: "Failed in an earlier run of this commit".
- The section is green only when every obligation in the plan had tests and all of them passed, with no earlier failure.
- Suggested tests are listed apart. A failure there is a warning.
- A trial plan's run is a trial: it clears nothing.
- One run at a time for a frozen set, at most 50 tests in a run, and Qivvera stops waiting after 30 minutes.
- When GitHub does not answer a start, Qivvera looks for the run and never starts a second one.
- **Re-run** on GitHub's own page does nothing. Start a new run in Qivvera.
- Known limit: the pull request's code runs on the same GitHub machine as the tests, so hostile code could falsify what they
  report. Do not use this for code you do not trust.

| Notice | Who gets it |
|---|---|
| Test run ended | The application's Authors, except the person whose page found the result. Not sent when the run gives a result: that has its own notice |

| Call | What it does |
|---|---|
| `GET /api/frozen-sets/:setId/runs` | The latest run in full, every earlier run, and what this person may do. Any role. Never calls GitHub |
| `GET /api/verification-runs/:runId` | One run in full. Any role |
| `POST /api/plans/:planId/runs` `{requestKey, digest}` | Author starts a run (201; 200 for a repeated key) |
| `POST /api/verification-runs/:runId/sync` `{}` | Looks at GitHub now, at most once every 4 seconds. Any role. Takes no result from the caller |
| `POST /api/verification-runs/:runId/cancel` `{}` | Author cancels |

| Refusal (409) | When |
|---|---|
| `PLAN_NOT_APPROVED`, `PLAN_CHANGED`, `PLAN_STALE` | The plan is not approved, is not the latest version, or is out of date |
| `NO_TEST_TO_RUN`, `TOO_MANY_TESTS` | The plan names no existing test, or more than 50 |
| `WORKFLOW_MISSING`, `WORKFLOW_DISABLED` | The workflow file is not on the default branch, the token has no Actions access, or the workflow is turned off |
| `RUN_ACTIVE`, `RUN_ENDED` | A run is already going; or the run to cancel has ended |

**Deploying:** schema 15 goes out with this build (an older build refuses a schema-15 database). Apply
`backend/server/evaluation/permissions.sql` again for the two new tables.

## The result (step 6)

Spec: [SPEC-disposition.md](../spec/verification-workflow/SPEC-disposition.md). On the frozen set's page, under Test runs.
When a run ends with results, Qivvera works out **READY**, **NOT READY** or **INDETERMINATE** for the pull request's
commit and stores it with the run. Code decides, by fixed rules. No model has a part in it, and nobody can edit it.

READY means that every accepted obligation has a policy and approved tests that check all of it, and they passed at this
commit. **It is not a release approval.**

**First, each obligation gets a state.** The first row that applies counts.

| State | When |
|---|---|
| Broken | One of its tests failed at its check, in this run or in an earlier one of the same commit |
| Could not be checked | One of its tests did not reach its check, was skipped or is missing, or the run does not count |
| Not fully tested | It has no test that runs, its tests check only part of it, its test is outdated, or an Author said that a test of it, or the obligation itself, is wrong |
| Holds | All its tests passed, and they check all of it |

**Then the states give the result.** Again the first row counts.

| Result | When |
|---|---|
| INDETERMINATE | A **critical** obligation could not be checked |
| NOT READY | An obligation is broken, or not fully tested |
| READY | Every obligation holds, and the evidence of every earlier run can still be read |
| INDETERMINATE | Anything else |

**Things to know**

- **A trial, and a run that failed, timed out or was cancelled, gives no result.** After a trial the page says how many
  obligations have no policy, and the change stays INDETERMINATE.
- **Running again never clears a failure.** Neither does dropping the test from the plan or changing the test. The way
  out is a new commit of the application with a new evaluation or, when it is the test that is wrong, the next section.
- An obligation is **critical** unless each of its policies states `low`, `medium` or `high`. A policy without a severity,
  or a policy check from before schema 14, counts as critical, and the page says so.
- A result goes **out of date** with a newer commit, policy check, coverage check or plan, or when a newer run ended and
  gave no result. It stays readable, and an out-of-date READY is never shown in green.
- Suggested tests that did not pass are listed as warnings. They never decide.
- **Download the record** gives the exact stored record with its SHA-256 digest. A record that no longer matches its
  digest is neither shown nor downloaded.
- If a result cannot be made, the run still ends and keeps its evidence. Run the tests again.
- Runs from before schema 16 have no result. Run the tests again.

| Notice | Who gets it |
|---|---|
| Result ready | Every Author and Policy Authority of the application, once each, except the person whose page found the result |

| Call | What it does |
|---|---|
| `GET /api/frozen-sets/:setId/results` | The newest result, why it may be out of date or why there is none, and the earlier ones. Any role |
| `GET /api/verification-results/:resultId` | One stored result. Any role |
| `GET /api/verification-results/:resultId/export` | The record and its digest as a file. 409 `RESULT_INTEGRITY_FAILED` when they no longer match |

No route takes a result or evidence from a caller, or changes or deletes a stored result.

**Telling the pull request on GitHub (off).** With `QIVVERA_VERIFICATION_GITHUB_WRITE=true` on the backend, each new result
sets the commit status **"Qivvera verification"** on that exact commit and keeps one comment on the pull request up to date.

- It is a success only for READY. NOT READY and INDETERMINATE are failures, and an out-of-date READY is an error, so a
  branch rule that requires this status blocks merging.
- The development repository's token then also needs Commit statuses and Pull requests: read and write.
- The comment names the obligations in the way. It holds no test output, policy text or people's names. Everyone who can
  read the repository can read it.
- Before it is switched on anywhere, the product owner approves the wording in AGENTS.md, which today allows no such write for this
  flow. It has only been tried against a stand-in for GitHub.
- If GitHub refuses, the page says so once and nothing is repeated. The result is not affected.
- The status is written when a result is made. If the plan changes later, it stays as it was until the next result.
- It is separate from PR assurance's "Qivvera" status and its setting.

**Deploying:** schema 16 goes out with this build (an older build refuses a schema-16 database). Apply
`backend/server/evaluation/permissions.sql` again for the new table.

### When a test and its obligation disagree

A test can fail because it expects the wrong thing. Then the application is right and the test has to change. The AI analyst
finds such a disagreement, and an Author says which one to follow. **Nobody can report one by hand, and one Author is enough.**

**Where the question comes from**

- **Before a run:** with every coverage check that uses AI. The question is in the plan, under that obligation.
- **After a test failed at its check:** in the newest result, open **Is it the test that is wrong?** under the failure, tick the
  confirmation and click **Compare them**. The analyst reads that test as it was when it ran. It is not told that it failed.

The question shows two texts side by side: what the obligation or its policy says, and what the test expects. Qivvera has checked
that both are exact copies. The answers:

| Answer | What follows |
|---|---|
| The test is wrong (recommended) | The test counts neither when it fails nor when it passes. The obligation is "not fully tested" until the test is changed, coverage is checked again and a new plan is approved and run |
| The test is right, the obligation is wrong | The obligation counts as not fully tested, and its failures still count. The frozen set needs a new version, which Qivvera cannot make yet, so a plan with it cannot be approved |
| They do not disagree | The test is used as it is, and its failure counts |

**Things to know**

- **An answer never makes a change READY.** That needs a changed test and a new run.
- An answer that changes the result stores the next result at once and tells the pull request, if that is switched on. The earlier
  result stays as it was.
- A plan that is not approved gets its next version. An approved plan stays as it is; the answer is used in the next one.
- An answer can be changed. Every answer is kept with who gave it and when, and the newest counts.
- If the analyst finds no disagreement, that is final for this test at this commit. Only a comparison that failed, or had no answer
  for 15 minutes, can be asked for again.
- **What goes to the AI model:** the obligation, the text of the policies linked to it, and the code of the test and the helpers it
  calls. The coverage check now sends the policies' text as well; its confirmation says so.
- An Xray test case that disagrees is listed for an update, without a question: a test case is never evidence.

| Notice | Who gets it |
|---|---|
| A test disagrees with its obligation | Every Author of the application |

| Call | What it does |
|---|---|
| `POST /api/verification-results/:resultId/conflict-checks` `{requestKey, obligationId, runId, path, line, aiConfirmed}` | Author has one failed test compared (202; 200 for a repeated key) |
| `POST /api/test-conflicts/:conflictId/answer` `{answer, checks, reason, after}` | Author answers (200). `after` is how many answers the page showed. `checks` says how much the test checks, for "they do not disagree" before a run |
| `POST /internal/conflict-checks/:checkId/save` and `/fail` | The agents service's answer (service token) |

| Refusal (409) | When |
|---|---|
| `RESULT_CHANGED`, `NOT_AN_OPEN_FAILURE` | There is a newer result, or the failure does not count any more |
| `CONFLICT_KNOWN`, `CONFLICT_CHECK_RUNNING`, `CONFLICT_CHECK_DONE` | There is already a question, a comparison is going, or it has ended without a disagreement |
| `AUTOMATION_CHANGED`, `OPENROUTER_NOT_CONFIGURED` | The application now has another automation repository, or no AI model |
| `CONFLICT_ANSWERED` | Somebody answered since the page was loaded |

**Deploying:** schema 17 goes out with this build (an older build refuses a schema-17 database). Apply
`backend/server/evaluation/permissions.sql` again for the three new tables. The agents service and the backend must be updated
together.
