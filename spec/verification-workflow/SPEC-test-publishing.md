# Spec: test-publishing (pull request and Xray) — V1

Status: **draft, not approved** (2026-12-27). Missing from the module map until now.
Module map: [capability-map.md](capability-map.md).

## Objective

Keep the approved tests: a pull request in the automation repository (D3) and test cases in Xray (D4).

## Today

Qivvera only reads Xray (`agents/qivvera_agents/sources.py`). It never writes to the automation repository.

## How it works

After the result, for tests the Author approved and whose counting run reached its check (D16):

- "Raise a pull request from `qivvera/…` to `main`?" On yes, Qivvera opens it, naming the obligations and linking the
  plan and runs. The automation team reviews and merges.
- "Create 1 test case and update 1 in Xray?" On yes, Qivvera writes them and links each to the change's Jira issue.

The two questions are separate. "Not now" keeps the branch and the drafts.

## Rules

- Nothing is written without that yes, for that exact commit and those exact test cases.
- Qivvera never merges and never deletes a branch unless a person asks.
- A write with no answer is **not** repeated. Qivvera looks for what exists (by branch, or by a marker on the test case)
  and shows "done", "not done" or "not known, check by hand".
- Partial success is shown item by item.
- The Xray key must belong to a user who may create and edit tests in that project; the registration check says if not.
- Text written to Xray and to the pull request contains no secrets or full account numbers.

## Data and interfaces

- New table: `publications` (kind, plan, items, status, external key or number, asked and answered by).
- `POST /api/plans/:planId/pull-request`, `POST /api/plans/:planId/xray`. Written by Node with the application's keys.

## Success criteria

1. A yes opens exactly one pull request; a second click opens none.
2. After the merge, the next coverage check finds the tests as covered.
3. With no Xray connection the question is not asked and the reason is shown.
