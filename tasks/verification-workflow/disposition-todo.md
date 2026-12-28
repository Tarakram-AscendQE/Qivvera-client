# Tasks: disposition (the result)

Spec: [SPEC-disposition.md](../../spec/verification-workflow/SPEC-disposition.md). One commit per task, tests first.

- [x] 1. The rules, pure: states per obligation, earlier failures, accepted challenges, severity, the result (`result-rules.mjs`).
  Accept: table-driven tests for every state and rule and their order; running again, dropping a test or replacing it never gives
  READY after a failure; an accepted challenge read against all runs, not only the one it was raised on.
- [x] 2. Schema 16 and the results store: made with the run's end, read, exported; notice; out of date. Three `GET` routes.
  Accept: trials and unfinished runs have none; stored once; damaged records are never shown as a result; a result that cannot be
  made still ends the run with its evidence; the set's lock is taken before the run's row; cross-tenant negatives.
- [ ] 3. The Result section on the frozen set page.
  Accept: every role reads it; keyboard and screen reader; old answers change nothing.
- [ ] 4. The pull request: commit status and comment behind `QIVVERA_VERIFICATION_GITHUB_WRITE` (off).
  Accept: nothing is written when off; exact commit; a refusal is shown and not repeated; PR assurance unchanged.
- [ ] 5. Browser journey, docs, full suites. Database copy to schema 16 and restart, when no test run is going.
- [ ] 6. **Blocked by Q6.** Challenges (schema 17): raise, decide, the new result; two `POST` routes, two notices, the forms.
  Accept: roles, the raiser cannot decide, replay, one open at a time, a lost race changes nothing.

Until task 5: no backend restart and no rebuild of `frontend/dist`, because the user is testing VP-184 on the running copy. A
restart would apply a half-finished `schema-v16.sql` to the database copy.
