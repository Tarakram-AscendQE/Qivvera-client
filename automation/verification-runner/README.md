# The verification runner

The files an automation repository needs so that Qivvera can run the tests of an approved plan there, in GitHub Actions
(`spec/verification-workflow/SPEC-test-execution.md`). `files/` is copied as it is to the root of that repository, on its
default branch. V1 is written for VendorPay: another application needs its own "Start …" steps in the workflow.

| File | What it does |
|---|---|
| `files/.github/workflows/qivvera-verification.yml` | Job 1 starts the application at one commit and runs the asked tests. Job 2 publishes what they did |
| `files/qivvera/tests.mjs` | Checks what Qivvera sent, compares the asked list with what Playwright would run, runs it |
| `files/qivvera/facts-reporter.mjs` | Playwright reporter: plain facts about each test, no verdict |
| `files/qivvera/publish.mjs` | Writes the facts and their SHA-256 into one check run |
| `files/qivvera/shared.mjs` | Limits, masking and the hand-over folder |

What a failure means is decided in Qivvera (`backend/server/evaluation/run-rules.mjs`), not here.

## Test it

```bash
cd automation/verification-runner
npm ci && npx playwright install chromium
npm test
```

The tests use the Playwright version VendorPay's automation repository uses, on small made-up tests that end in every way
Qivvera must tell apart. The workflow file can only run on GitHub, from the default branch: its first real run is after the
merge.
