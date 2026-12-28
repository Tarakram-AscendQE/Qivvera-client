# Tasks: test-execution (spec/verification-workflow/SPEC-test-execution.md)

Design: the workflow's reporter sends facts; Qivvera's code classifies them (one pure module). A run row is stored before
GitHub is asked, and ends once. Evidence is a second, insert-only table. GitHub is reached only through a small runner
interface. The two files for the automation repository are kept and tested in `automation/verification-runner/`, then
copied to the VendorPay automation repository on a branch.

- [x] 1. The files for the automation repository: reporter, test selection with the list check, publisher, workflow. Verify:
      real Playwright (the pinned version) on small made-up tests, covering every row of "What each test did".
- [x] 2. Run rules, pure: which tests a plan runs, what each fact means, what evidence is accepted. Verify: unit tests, on
      evidence that task 1 really produced.
- [x] 3. Backend: schema 15, runner, start / read / sync / cancel, notices, permissions, cross-tenant test; the plan says
      when it cannot run. Verify: backend tests.
- [x] 4. Screen: the Test runs section. Verify: component tests.
- [x] 5. Browser suite, docs, full check. Verify: `verification-browser.py`, `npm run check` in parallel parts.
- [ ] 6. Database copy to schema 15, restart; push the branch to `prcheck-live/prcheck-verifiers`; the user merges it, then
      checks coverage, makes the plan and runs it.
      Done 2026-12-28: copy at schema 15 and restarted; branch `qivvera-verification-workflow` pushed (3c77daf), `main` not
      touched. The user merged it on 2026-12-28 (6272d56); GitHub lists the
      workflow as active. Open: the user's own run on VP-184.
