# Spec: test-repair (step 7, Test Fixer) — V1

Status: **draft, not approved** (2026-12-27).
Module map: [capability-map.md](capability-map.md).

## Objective

When a planned test cannot run because of the test itself, find out why and propose a fix, without ever changing what it
checks. The design follows myAstra (D1).

## Which failures

| What happened | Action |
|---|---|
| Failed at its check, with expected and received values | **No repair.** The application is broken (D16); it is evidence |
| Never reached its check: does not compile, login, element or endpoint not found, test data, timeout | Repair |
| The test files could not be loaded (compile or import error), found by the load step | Repair |
| The application did not start, or the environment check ran and failed | No repair. Reported as not assessed |

The reporter must tell these apart first ([SPEC-test-execution.md](SPEC-test-execution.md)); today it cannot.
When files cannot be loaded, nothing runs, so no environment check exists either: that is not an environment failure.

## How it works

1. One deep agent, the **Test Fixer**, separate from the Writer (D24), reads the failure, the logs, the trace and the
   test.
2. It says which kind of failure it is, then proposes a change. It may ask the Author
   ([SPEC-agent-questions.md](SPEC-agent-questions.md)).
3. Code checks the change. The Author sees the difference and approves it (D14, D5).
4. The fix is a new commit on the Qivvera branch, and the test runs again.

## Rules code enforces

- Only tests in the approved plan (new, or marked needs update) (D29). Any other failing test is reported, never changed.
- May change locators, waits, setup and helpers. **Never an assertion, an expected value, or the test's name**, and never
  adds `skip`, `only` or a longer retry that hides a failure (D14).
- The same applies to assertions **inside helpers** (`support/vendorpay.ts` uses `expect`).
- A helper is shared. A helper change that affects any test outside the approved plan is refused (D29).
- The Test Fixer makes every repair, whatever its size (D28). The same protected paths as generation.
- At most **3 tries** per test, then a person takes over (D16).
- The failure before each repair stays recorded and visible.
- If the Fixer concludes the application is at fault, it proposes no change and says so; a person decides.

## Data and interfaces

- New table: `repair_attempts` (test, attempt, failure, diagnosis, proposed difference, approval, new commit).
- Agents route `POST /v1/repairs/:id/run`; the same storage, consent and key rules as generation.

## Success criteria

1. A moved endpoint path in setup is repaired and the test then reaches its check.
2. A proposed change to an expected value is refused by code.
3. A failing assertion is never sent to repair.
4. After three failed tries the test is reported for a person and the result is not READY.
