# Tasks: test-coverage (spec/verification-workflow/SPEC-test-coverage.md)

- [ ] 1. Parser: per test, the endpoints it calls and the helpers it calls; helpers' endpoints. Verify: `test_codegraph.py`.
- [ ] 2. Matching rules (pure): candidates, batches, answer checks, statuses. Verify: `test_coverage.py`.
- [ ] 3. Schema 13 and the backend: start, read, save, fail, notices, permissions; cross-tenant tests. Verify: backend tests.
- [ ] 4. Agents job and its route: read the repository, ask the analyst, save once. Verify: `test_coverage_job.py`, `test_coverage_api.py`.
- [ ] 5. Screen: the Test coverage section, AI box, trial label; docs. Verify: frontend tests, `npm run check`, browser suite.
- [ ] 6. Run by hand on VP-184 with the user.
