# Spec: test-execution (step 5a, running the tests) — V1

Status: **draft, not approved** (2026-12-27).
Module map: [capability-map.md](capability-map.md).

## Objective

Run the tests of an approved plan against the pull request's exact commit, in GitHub Actions (D12), and bring back
evidence that can be checked.

## Today (checked in code)

PR assurance already starts `qivvera-pr-assessment.yml` in the automation repository with `app_sha` and
`correlation_id`, follows the run, reads progress and evidence from one check run, and verifies the evidence digest
(`backend/server/pr-assurance/`). What it cannot do yet:

- The workflow has no input for **which tests** to run; it runs them all.
- It runs on `main`. New tests live on a Qivvera branch.
- One job both runs the tests and writes the result (D19 wants two).
- It is written for VendorPay (checkout path, start commands). Each application needs its own.

## How it works

1. Code takes the approved plan's tests plus the environment check.
2. Start the workflow with `app_sha`, `correlation_id` and the new optional `tests` input. With no `tests` input the
   workflow behaves as today, so the PR assurance demo keeps working.
3. The workflow is dispatched on a branch: `main` for existing tests, `qivvera/<tenant>/<plan id>` for new ones.
4. Refuse the result if the run's `head_sha` is not the automation commit the plan pins, or the branch commit the person
   approved.
5. Read progress and evidence as today. Store the evidence once; it is never edited.

## Three kinds of run

| Kind | Which tests | Counts as evidence? |
|---|---|---|
| Existing tests | From the approved plan | Yes |
| Trial of a new test | On the Qivvera branch, before the Author approves it | No, shown only |
| After approval | New tests, at the exact approved commit | Yes (D17) |

A plan marked **trial** (D23) runs the same way and gives no result.

**Which run gives the result.** One run holds every planned test. With only existing tests it runs on `main`. When
tests were written or updated, it runs at the approved branch commit and includes the existing ones. Failures seen in
earlier runs of the same commit still stand. Until `test-generation` is built, a Write line has no test, so that
obligation is INSUFFICIENT and the result is NOT READY.

**Trials run AI-written code before its test is approved.** Approving the plan allows trial runs, in GitHub Actions
only; approving each test is what lets its result count. No trial starts until the two-job workflow (D19) is in place.

## What the automation repository needs

A person with write access makes these changes on `main`, by hand, once. Qivvera never writes to `main`.

| Change | Why |
|---|---|
| Workflow: optional `tests` input | Run only what the plan names |
| Workflow: two jobs, tests in one and publishing in the other (D19) | A test written by AI never holds the token that writes results |
| Reporter: separate "failed at its check" from "never reached it" (D16) | Today every failure outside an `arrange:` step is VIOLATED, including timeouts and script errors |
| Token: Contents write, Pull requests write, Actions read and write, Checks read (D18) | Branch, pull request, start and read runs |
| Branch rule on `main` blocking direct pushes (D18) | A token cannot be limited to one branch |

The registration page checks the token and the workflow's inputs and says what is missing.

## Rules

- A branch used for a run may differ from `main` only in test folders. The workflow, reporters, `package.json`, lock file
  and Playwright configuration must be identical; otherwise there is no run.
- A start request GitHub does not answer is **not** repeated; Qivvera looks for the run by its correlation id.
- A run with no result in 15 minutes is timed out. A person may cancel. Neither gives a disposition.
- Test names must be unique: evidence is matched by name. Names are passed to the workflow escaped and matched exactly,
  and the evidence must hold every requested test.
- A **load step** (list the tests without running them) comes before the run. A file that does not compile or import is
  reported as its own outcome, "could not load", and goes to repair. Playwright is expected to run no test at all when a
  file fails to load; confirm this when building.
- GitHub limits the check run text to 65,000 characters, so a run carries a limited number of tests. Code refuses a
  larger plan and says so; nothing is cut silently.
- The runner sits behind one small interface (start, find, progress, evidence), so Qivvera's own runner can replace
  GitHub Actions later without changing plans or results.

## Data and interfaces

- New tables: `verification_runs` (plan, kind, app commit, automation commit, status, correlation id, GitHub run) and
  `verification_evidence` (run, evidence text, SHA-256).
- `POST /api/plans/:planId/runs`, `GET /api/verification-runs/:runId`, `POST .../cancel`. Polling, as today.

## Boundaries

- Never: run tests on a Qivvera server; pass a model key or Jira credential into the workflow; run a branch that fails
  the difference check.
- Known limit: the pull request's code shares the runner with the tests, as today. Isolating it is needed before
  untrusted customer code.

## Success criteria

1. On VP-184 only the planned tests and the environment check run, at the PR's head commit.
2. A branch that changed the workflow file is refused before any run starts.
3. A lost dispatch answer never starts a second run.
4. PR assurance still works with the changed workflow.
