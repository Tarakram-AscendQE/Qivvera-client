# Tasks: test-coverage (spec/verification-workflow/SPEC-test-coverage.md)

- [x] 1. Parser: per test, the endpoints it calls and the helpers it calls; helpers' endpoints. Verify: `test_codegraph.py`.
- [x] 2. Matching rules (pure): candidates, batches, answer checks, statuses. Verify: `test_coverage.py`.
- [x] 3. Schema 13 and the backend: start, read, save, fail, notices, permissions; cross-tenant tests. Verify: backend tests.
- [x] 4. Agents job and its route: read the repository, ask the analyst, save once. Verify: `test_coverage_job.py`, `test_coverage_api.py`.
- [x] 5. Screen: the Test coverage section, AI box, trial label; docs. Verify: frontend tests, `npm run check`, browser suite.
- [x] 5a. Parser: endpoints reached through the tests' own client. Verify: `test_codegraph.py`.
- [ ] 5b. No recognised test → NOT_CHECKED, never MISSING. Verify: `test_coverage.py`.
- [ ] 5c. Green banner only when all covered and not a trial. Verify: `coverage-section.test.tsx`, rebuild.
- [ ] 5d. A multi-line quote in the save test; rerun the whole frontend suite with nothing else running.
- [ ] 5e. Database copy to schema 13; restart the backend and agents.
- [ ] 6. Run by hand on VP-184 with the user.
