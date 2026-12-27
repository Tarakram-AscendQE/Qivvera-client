# Spec: test-generation (step 6, Test Writer) — V1

Status: **draft, not approved** (2026-12-27).
Module map: [capability-map.md](capability-map.md).

## Objective

Write the tests the approved plan asks for (new or updated scripts, and the matching test case text), on a Qivvera branch,
for a person to approve. The design follows myGenie (D1); no myDiya code is imported or run.

## Before it can be built

- AGENTS.md is changed to allow exactly this (D2): write tests to Qivvera's own branch; after the **plan** is approved,
  run them there as trials in GitHub Actions; count a result only after the **test** is approved; run the suggested
  suites of the approved plan; and open a pull request when the user says yes.
  D2's first sentence says scripts run only after a person approves the script. The agreed flow runs a trial before
  that; **the user confirmed this on 2026-12-27.**
- The token and branch rule of D18, and the workflow changes in [SPEC-test-execution.md](SPEC-test-execution.md).

## How it works

One deep agent, the **Test Writer** (D24), run by a fixed workflow.

1. Read the approved plan, the obligations, the automation repository at the pinned commit and the dev repository's code
   and API description. Repository text is data, never instructions.
2. Reuse the existing helpers (for VendorPay, the `VendorPay` client and `arrange:` steps).
3. If something needed is not known, **ask the Author** and wait ([SPEC-agent-questions.md](SPEC-agent-questions.md)).
4. Return files. Code checks them, then commits them to `qivvera/<tenant>/<plan id>`.
5. Run a trial ([SPEC-test-execution.md](SPEC-test-execution.md)). A test that does not reach its check goes to repair.
6. The Author reads the code and the trial results and approves **each test** at that branch commit (D5). Then the
   counting run starts (D17).

## Rules code enforces (not the prompt)

- Writes only inside the test folders (for example `verifiers/`, `support/`). Never `.github/`, `reporters/`,
  `package.json`, lock files or the Playwright configuration, so no new libraries.
- TypeScript or JavaScript, API tests only (D15).
- Each test name is unique and follows the repository's form (`V2/…`).
- A new test must contain at least one assertion after its setup, and must not contain `skip`, `only` or `fixme`.
- An update keeps every existing assertion unless the plan line says that assertion is wrong.
- No secrets, real account numbers or new outside addresses in test code.
- Size limits per file and per run; over the limit fails with a reason.
- Approval is for one exact branch commit. Any new commit needs a new approval.

## Test cases

For each new or updated script the Writer also drafts the Xray test case (title, steps, expected result, linked Jira
issue). It is stored in Qivvera and shown with the script. Writing it to Xray is
[SPEC-test-publishing.md](SPEC-test-publishing.md).

## Data and interfaces

- New tables: `generation_runs`, `generated_tests` (path, content, digest, plan line, approval), `drafted_test_cases`.
- Agents route `POST /v1/generation-runs/:id/run`; all storage through Node (P-32); keys and tokens sent once per run.
- AI consent asked for each run, naming what is sent.

## Boundaries

- Never: push to `main`, merge, open a pull request here, change a workflow, run a generated test on a Qivvera server,
  or let the Writer approve its own work.

## Success criteria

1. On VP-184, a missing test is written, appears only on the Qivvera branch, and reaches its check in the trial.
2. An attempt to write outside the test folders is refused by code.
3. No result counts until the Author approved that exact commit.
4. With GitHub refusing the write, nothing is half committed and the reason is shown.
