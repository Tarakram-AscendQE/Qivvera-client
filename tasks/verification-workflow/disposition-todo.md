# Tasks: disposition (the result)

Spec: [SPEC-disposition.md](../../spec/verification-workflow/SPEC-disposition.md). One commit per task, tests first.

- [x] 1. The rules, pure: states per obligation, earlier failures, accepted challenges, severity, the result (`result-rules.mjs`).
  Accept: table-driven tests for every state and rule and their order; running again, dropping a test or replacing it never gives
  READY after a failure; an accepted challenge read against all runs, not only the one it was raised on.
- [x] 2. Schema 16 and the results store: made with the run's end, read, exported; notice; out of date. Three `GET` routes.
  Accept: trials and unfinished runs have none; stored once; damaged records are never shown as a result; a result that cannot be
  made still ends the run with its evidence; the set's lock is taken before the run's row; cross-tenant negatives.
- [x] 3. The Result section on the frozen set page.
  Accept: every role reads it; keyboard and screen reader; old answers change nothing.
- [x] 4. The pull request: commit status and comment behind `QIVVERA_VERIFICATION_GITHUB_WRITE` (off).
  Accept: nothing is written when off; exact commit; a refusal is shown and not repeated; PR assurance unchanged.
- [x] 5. Browser journey, docs, full suites. Database copy to schema 16 and restart, when no test run is going.
  Checked 2026-12-28: backend 1,304 pass and 6 fail (backup and restore tests: this computer has no PostgreSQL client tools);
  agents, frontend (697) and the verification browser suite (16 checks) pass. The other native browser suites were not run.
  Not tried yet: a result on real data, and the status and comment on real GitHub.
- [ ] 6. **Waits for the user's yes to the details.** Conflicts between a test and its obligation (schema 17): the Test Coverage Analyst's
  CONFLICT answer, the question to the Author, the new result. To be split into smaller tasks once approved.
  Accept: both quotes exact or dropped; an unanswered conflict blocks the plan's approval; an answer never leads to READY by itself;
  nobody can set a failure aside without a checked conflict; roles, replay, a lost race changes nothing, cross-tenant negatives.
