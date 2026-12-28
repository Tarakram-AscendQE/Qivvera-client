# Spec: verification-plan (step 4) — V1

Status: **approved** by the user (2026-12-27) and **built**; not yet run on real data. Q1 was not answered, so its recommended answer a) is built.
Module map: [capability-map.md](capability-map.md). Decisions D1–D29 are recorded there.

## Objective

Turn the coverage result into one plan the Author can read, change their mind about, and approve. Nothing is run or
written before that approval.

## Today

The coverage check (step 3) records, for each accepted obligation, a script status, a test case status and the tests
behind them. There is no plan, and nothing records that a person agreed a test really checks an obligation.

## When it can start

The latest coverage check for the set that is DONE, was made with AI, and is for the latest policy check round. A check
without AI only lists candidates, so no plan is made from it; a newer running, failed or no-AI check does not replace the
last good one. A check made before the test list was stored says "not recorded, check again". A trial check gives a plan
marked **trial** (D23).

## What the plan holds

Code builds it from the coverage result. No model writes it.

| For each accepted obligation | Plan line |
|---|---|
| Covered | **Run** these existing tests |
| Needs an update | **Update** this file at this place, with the reason |
| Missing | **Write** a new test (and a new Xray test case) |
| Cannot be tested by Qivvera in V1 | **Gap**, with the reason |
| Not checked (files not all read, or a quote not verified) | **Undecided**: the Author picks a test, asks for one to be written, or marks a gap. The plan cannot be approved while any line is undecided |

The test case is planned separately from the script. A covered script with a missing case is **Run** plus "write the
Xray case". With no Xray connection, no test case is planned and the plan says so; it does not block anything.

- **Run** holds only tests the check judged as checking the obligation (all or part) with no skip or focus mark. A test
  that was only found, not judged, never gets there.
- Each planned test records whether it checks all of the obligation or part of it, and who said so. The Author can
  confirm that several partial tests together check all of it.
- **Gap** is needed because V1 writes API tests only (D15). A screen or log rule that already has a test (for example
  `V4/ui-masked`) is simply run; the gap is for one that has none. A missing test starts as **Gap** when the obligation
  names no endpoint, else **Write**; the Author can switch either way and gives a reason.
- The Author can change a line: drop a test that does not really check the obligation, or add an existing test by name.
  Each change is recorded with who made it. Dropping the last test leaves the line **Undecided**, never an empty Run.
- A test is stored with its file, its own title and its full title. Two tests with the same own title block approval,
  because the evidence is matched by that title.
- **A test that disagrees with its obligation** (D30) is not planned until the Author has answered the question about it. An open question,
  or an obligation found to be wrong, blocks approval. See [SPEC-disposition.md](SPEC-disposition.md).
- **Suggested suites** (D21): the other tests in the same files as a planned test. Code lists them, labelled as not
  judged; the Author can untick them. A failure there is a warning, never the result.
- Every run also includes the environment check (`V1/qe-runs-head-commit`); without it no result counts. If it is not
  among the tests read, the plan cannot be approved and says why.
- Where the linked policy rule names a check, that check is listed for the obligation, marked "named by the policy".

## Rules

- The plan pins: the frozen set and its digest, the policy check round, the coverage check, the pull request's head
  commit, the automation repository's commit, the policies repository's commit and the version of the plan rules. Trial
  and "no policy" are part of the digest. If any pin changes, the plan is **stale** and cannot be approved or run.
- Approval reads both repositories' heads again from GitHub. If GitHub cannot be read, approval is refused.
- A change names the version and digest it was made from; if that is no longer the latest, it is refused. Only the
  latest version can be approved. A change after approval makes a new, unapproved version.
- Approval covers the exact plan digest the person saw. A changed line makes a new plan version that needs approval.
- The Author approves (D5). The record says "approved by the Author" and never claims independent approval.
- Approving is what confirms "covered". Later steps use only the obligation-to-test links in the approved plan.
- A stored plan is never edited. A new version is a new record.

## Data and interfaces

- `verification_plans`: one immutable record per version (frozen set, version, pins, canonical body, digest, maker).
- `verification_plan_approvals`: insert only (plan, digest, approver, both heads seen, time).
- "Stale" is worked out from the stored pins when the plan is read. Reading writes nothing and does not call GitHub.
- `GET /api/frozen-sets/:setId/plans`, `POST` (make from the latest coverage check),
  `POST /api/plans/:planId/versions` (a change), `POST /api/plans/:planId/approve` with the digest shown.
- Notice to the Author when a plan is ready, and when approval finds that it has gone stale.
- Screen: a "Verification plan" section under Test coverage.

## Boundaries

- Always: tenant from the session, a cross-tenant negative test on every route, request key on every write.
- Never: a plan line invented by a model; approval of a plan the person did not see.

## Success criteria

1. On VP-184, every accepted obligation appears exactly once, with one of the four actions.
2. A new commit on the pull request marks the plan stale and approval is refused.
3. A dropped test is not run and is not used as evidence.
4. A Policy Authority and a Viewer can read the plan and are offered no action.

## Out of scope

Writing tests (test-generation). Running them (test-execution).

## Open question

**Q1. An obligation needs a check Qivvera cannot write as an API test, and none exists.** Likely example on VP-184:
"Keep the documented and exposed bank-change API surface consistent" (no test for it is expected; not confirmed).
a) It stays a gap, so the result is NOT READY until a person adds the test to the automation repository (recommended:
honest, and no rule changes). b) Qivvera also writes browser tests in V1 (changes D15; more work).
