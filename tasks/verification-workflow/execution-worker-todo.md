# Execution worker: tasks

Spec: [SPEC-execution-worker.md](../../spec/verification-workflow/SPEC-execution-worker.md). Branch `feat/verification-workflow`, local commits only.
Order: the riskiest part first. Each task ends with its tests passing and one commit.

- [x] **1. The containers, without the database or the page.** Modules that fetch both repositories and run the asked tests in containers.
  - Accept: VendorPay #6, #7 and #8 give 2, 1 and 0 broken rules at their exact commits, as on GitHub. No internet while the tests run.
    Nothing is left afterwards. No token in arguments, files or logs.
  - Verify: a script run against the real repositories; unit tests for the git and container commands.
  - Done 2026-12-28. With the tests as they were for the stored GitHub results (dfaa599), all 14 checks of #6, #7 and #8 are the same as on GitHub: 3, 2 and 0
    failed checks (2, 1 and 0 broken rules), in about 40 s each. Today's tests skip two checks on #6 and #7 on purpose (changed on 3 and 4 December).
    `npm run test:execution` proves the rest with real containers.
- [x] **2. Runner files.** The list check, the test run and the facts reporter move to Qivvera's side, without anything from GitHub Actions.
  - Accept: the existing tests of these files pass in their new place.
- [x] **3. Schema 18 and the run's record.** Runner, lease, start steps, image digests, log. Claim, progress, end, expire.
  - Accept: two workers never take the same run; a lost lease saves nothing; an abandoned run ends; another tenant's run is never claimed.
  - Done 2026-12-28. `test/run-queue.test.mjs` (also with the worker's own database login, `execution-permissions.sql`), and the two-tenant test in
    `test/evaluation-http.test.mjs`.
- [x] **4. The worker process.** Claims, renews, runs, saves, cleans up, stops when cancelled or told to stop.
  - Accept: tests with stand-in containers for each ending; one test with real Docker.
  - Done 2026-12-28: `npm run dev:worker`. `test/execution-worker.test.mjs` for each ending.
- [x] **Checkpoint:** a real run from a stored, approved plan to stored evidence.
  - Done 2026-12-28, with the real worker program, a throwaway database and VendorPay's real pull requests, in about 45 s each: #6 NOT READY, #7
    INDETERMINATE (today's tests skip two checks there), #8 READY. Killed during a run: the run ends with its reason after the lease (2 minutes) and
    is not run again. Told to stop, and cancelled: ends at once. Also with the worker's own limited login. No token anywhere, nothing left behind.
- [x] **5. Start steps.** Stored per application, versioned, approved by an Author. Routes with cross-tenant tests.
  - Done 2026-12-28: `GET` and `POST /api/applications/:applicationId/start-steps`, `test/start-steps-http.test.mjs`. What looks like a password or a token
    is refused, because every role can read the steps.
- [x] **7. Execution Agent.** Proposes the start steps from both repositories; explains a run that could not start. (Before task 6, so that the page is
  built once.)
  - Done 2026-12-28: `backend/test/start-steps-proposal-http.test.mjs`, `agents/tests/test_start_steps.py`, and end to end between the two services in
    `agents/tests/test_start_steps_end_to_end.py`. The answers in these tests are scripted. How good a real model's proposal is has not been checked:
    a real call sends code to OpenRouter and costs money, so the user decides when. Compare it with `test/fixtures/start-steps-vendorpay.json`.
- [ ] **6. The page.** Start steps, stages, log, cancel, and clear words when a run could not start. The guide is updated.
- [x] **8. The GitHub Actions runner goes** (after the checkpoint): its code, `automation/`, the setting, the web role's right to save evidence.
  - Done 2026-12-28, before task 5: tests and page then only know one way. The browser journey runs through the real worker with stand-in containers.
- [ ] **9. Docs, diagram, full suites, graph.**
