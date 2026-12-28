# Spec: test-execution (step 5a, running the tests) — V1

Status: **approved** by the user (2026-12-27), built 2026-12-28. The workflow files are merged into the automation
repository's `main` (6272d56); the first real run on GitHub is still open. The files stay there for the MVP only; before a
real customer they move to a private Qivvera repository (capability map, "Deferred").
**Changed on 2026-12-28 by [SPEC-execution-worker.md](SPEC-execution-worker.md):** Qivvera's own worker runs the tests in containers. What is said
here about GitHub Actions, its workflow and its check run is replaced by that spec; the rest still holds.
Module map: [capability-map.md](capability-map.md). Decisions D12, D16, D17, D19, D21, D23.

## Objective

An Author runs the tests of an approved plan against the pull request's exact commit, in GitHub Actions, and sees what
each test did. The facts are stored once and never edited, for the next step (`disposition`) to decide from.

**This step says what each test did. It does not say READY or NOT READY.**

V1 runs only tests that **already exist** on the automation repository's default branch. Tests written by AI, and their
trial runs, come with `test-generation`; see "Later".

## Today (checked in code and in the VendorPay automation repository)

PR assurance starts `qivvera-pr-assessment.yml` with a commit and a run id, finds the run by that id, and reads progress
and evidence from one check run (`backend/server/pr-assurance/`). For a plan that is not enough:

| Today | Why it does not fit |
|---|---|
| It runs every test | A plan names its tests |
| Any failure outside an `arrange:` step counts as a broken rule, also a timeout or a script error | A test that never reached its check says nothing about the application (D16) |
| One job runs the tests and also holds the token that writes results | D19 asks for two jobs |
| After 15 minutes the run is timed out **before** GitHub is asked | If the page was closed meanwhile, a finished run is lost |

## The main choice: a second workflow file

The plan's runs use a **new** file, `.github/workflows/qivvera-verification.yml`, with its own reporter. The existing
workflow and reporters are not touched, so the PR assurance demo cannot break. (The first draft changed the shared file.)

The new workflow has two jobs:

1. **run-tests.** Holds no token that can write. Checks the inputs, starts the application at the exact commit, runs the
   named tests one at a time with no retries, and hands over the facts as a file.
2. **publish.** Runs no test and none of the application's code. Writes the facts and their SHA-256 into one check run.
   It runs even when the first job failed, so a broken run is reported as broken.

What this costs: progress shows the stage (waiting, running, publishing), not each test as it finishes. Showing each test
live would need the write token beside the tests, which D19 rules out.

## Which tests run

From the approved plan, by file and line at the pinned commit:

- the environment check (`V1/qe-runs-head-commit`), always;
- every test on a **Run** line;
- every test on an **Update** line in **extend** mode: it still runs, and its failure counts;
- the suggested tests left ticked, as warnings only (D21).

Not run: a test marked skip, fixme or fail, a test on an Update line in **replace** mode, and Write and Gap lines (they
have no test).

**The list is checked before anything runs.** The workflow first lists the selected tests without running them and compares
that list with the asked one. If they differ, or a file does not load, no test runs and the page shows the reason with
Playwright's own message. (Playwright reads file names as patterns, so a wrong file could otherwise be picked.)

At most **50** tests per run, because GitHub limits the check run's text. The plan says before approval when it has too many
tests, or no existing test to run, so nobody approves a plan and only then learns that it cannot run.

## Starting a run

1. An Author clicks **Run the tests** on an approved plan that is not out of date. One run at a time per frozen set.
2. Both repositories' latest commits are read again, as at approval. If one moved, the plan becomes out of date and
   nothing starts.
3. The run is stored first, then GitHub is asked **once**. If GitHub does not answer, the run is not started again;
   Qivvera looks for it by its id.
4. GitHub starts workflows on a branch, not on a commit. So the run's own commit is compared with the plan's. If they
   differ, the run ends without evidence.

**Re-run** on GitHub does nothing: a second result under the same run could hide the first one.

A finished plan can be run again. **A later pass does not erase an earlier failure for the same commit** (AGENTS.md). Both
stay visible.

## What each test did

The reporter sends plain facts: the test's file, line and title, Playwright's status, each error that ended the test with
the innermost step that raised it and the steps around it, and the time taken. **Qivvera's code** decides what
they mean, so the rule can be read and tested here:

| Shown as | When |
|---|---|
| Passed | It passed |
| **Failed at its check** | An error that ended the test came from an `expect`, outside setup (a hook, a fixture or an `arrange:` step) |
| **Did not reach its check** | It failed in any other way: a timeout, a script error, or a failure during setup |
| Skipped | It skipped itself while running |
| Missing | It was asked for and is not in the evidence |

Exactly how, because these cases are easy to get wrong (each one is a test):

- An `expect` that failed but was retried or caught does not count: only errors that ended the test do.
- An `expect` inside setup is a setup failure, whatever encloses it.
- A check that really failed stays failed, also if the test then times out or breaks while cleaning up.
- A check that was still waiting when the test's own time ran out did not finish, so it counts as "did not reach". Playwright
  can report this as an ordinary failed `expect`; only its message says so (found with the real version, 1.63.0).
- Playwright says "skipped" also for a test that never started, because a `beforeAll` or an earlier test of its group failed.
  That is "did not reach its check", not "skipped".
- A test that marks itself as expected to fail while running is never shown as passed.

And for the whole run:

- If the environment check did not pass, or the application's version changed during the run, **no** test in that run
  counts. The page says so first.
- If one test runs more than once (several browsers, or retries set inside the test file), the worst outcome counts.
- A test that signals a broken rule by throwing its own error, not with `expect`, shows as "did not reach its check". That
  can only hold back a READY, never give one.
- An `expect` used for setup outside an `arrange:` step can show as "failed at its check". The page shows the failed line
  and message; the way to object is in the `disposition` spec.

## Accepting the evidence

All of these must hold, or the run ends as failed with the reason and nothing is stored as evidence: the SHA-256 matches;
the run id, the full application commit and the full automation commit are this run's; every test in it was asked for;
each asked test is present or reported missing; and the check run was written by GitHub Actions. Long messages are cut by
the reporter at a fixed length and marked as cut. Account numbers are masked, as today.

## Ending a run

| Ends as | When |
|---|---|
| Completed | Evidence was accepted, whatever the tests did |
| Failed | The application did not start, the workflow broke, or the evidence was refused |
| Timed out | No evidence 30 minutes after the start. GitHub is always asked once more first |
| Cancelled | An Author cancelled it, or somebody did on GitHub, before there was evidence |

**Cancelling cannot hide a failure.** Cancel asks GitHub first; if the evidence is already published, the run is Completed
with it. If the plan is changed or goes out of date during a run, the evidence is still stored, against the plan version and
the commits it ran for.

Only a Completed run is evidence. A **trial** plan (D23) runs the same way and is marked trial everywhere.

## What people see

A **Test runs** section under the plan: the stage while it runs, then the obligations with their tests, what each did, what
was expected and received, and links to the test and the GitHub run. Suggested tests are listed apart, as warnings.
Failures come first. Every role on the application can read it; only an Author can start or cancel. The other Authors get
a notice when a run ends.

The page asks for progress while it is open. If nobody has it open, the result waits on GitHub and is fetched when
someone next opens the page, whatever their role. The notice is sent then too.

## Data and interfaces

- Schema 15. `verification_runs`: plan and digest, trial, both commits, the asked tests, status, GitHub run, who and when.
  Once ended it cannot change. `verification_evidence`: run, exact text, SHA-256; insert only.
- `POST /api/plans/:planId/runs` `{requestKey, digest}`, `GET /api/frozen-sets/:setId/runs`, `GET /api/verification-runs/:runId`,
  `POST /api/verification-runs/:runId/sync`, `POST /api/verification-runs/:runId/cancel`.
- Reading (`GET`) writes nothing and does not call GitHub. `sync` does: any role may call it, and it takes no status or
  evidence from the caller, only the run's id. No route accepts evidence.
- One small runner interface (start, find, read, cancel) hides GitHub Actions, so Qivvera's own runner can replace it
  later without changing plans or evidence.

## What the automation repository needs, once, on its default branch

| Change | Why |
|---|---|
| Add `qivvera-verification.yml` and its reporter | See above. Each application's file starts that application its own way; V1 delivers the one for VendorPay |
| The token registered for the application: Contents read, Actions read and write, Checks read | Start and read runs. No other write permission is needed in this step |

**Order matters:** this is a new commit in the automation repository, so every plan made before it goes out of date. Add
the files first, then check coverage and make the plan.

If the file or a permission is missing, **Run the tests** says which, and nothing starts.

## Boundaries

- Always: tenant from the session, a cross-tenant negative test on every route, a request key on every start.
- Always: file paths and lines reach the workflow as data, never pasted into a command.
- Never: run a test on a Qivvera server; send a model key, Jira credential or Qivvera secret to the workflow; repeat a start
  that GitHub did not answer; change the existing workflow, reporters or PR assurance code paths.
- Known limit: the pull request's code runs on the same machine as the tests, as today, so hostile code could falsify what
  they report. Two jobs protect the write token, not against this. Isolation is needed before untrusted customer code.

## Success criteria

1. On VP-184, only the planned tests and the environment check run, at the pull request's exact commit.
2. A test that only timed out is never shown as failed at its check. A test ended by a failed `expect` outside setup always
   is.
3. A lost answer from GitHub never starts a second run.
4. A run that finished while nobody had the page open is read, not timed out.
5. PR assurance's tests pass unchanged, and its workflow file is byte-for-byte the same.

## Later, with `test-generation` (kept from the first draft)

- Runs on a branch `qivvera/<tenant>/<plan id>`. It may differ from the default branch only in test folders; the workflow,
  reporters, `package.json`, lock file and Playwright configuration must be identical, or there is no run.
- Trial runs of a new test before the Author approves it: shown only, never evidence (approved 2026-12-27). After approval,
  a fresh run at the approved commit counts (D17) and includes the existing tests.
- The token's Contents and Pull requests write permissions, and the rule that blocks direct pushes to `main` (D18).

## To confirm while building

- ~~How to select tests.~~ Decided: file and line, with the whole path escaped. The list is compared by file and line, which is
  how a plan names a test.
- That the token already registered for VendorPay may start workflows. Registration does not check this today.

## Decided by the user, 2026-12-27

- **Q4:** AGENTS.md gets one new rule (section "Verification runs"): *"Qivvera may start the automation repository's fixed verification workflow, once per request, for tests named in a plan that an Author approved. The tests must already be on that repository's default branch. They run in GitHub Actions, never on a Qivvera server. Qivvera's server reads the evidence itself from that GitHub run; no route accepts evidence from a client."*
- **Q5:** Claude pushes the workflow files to `prcheck-live/prcheck-verifiers` on one new branch, once they are built and
  tested. The user reviews and merges it. `main` is not touched.
