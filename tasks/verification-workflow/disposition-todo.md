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

## Conflicts between a test and its obligation (D30; approved by the user, 2026-12-28)

- [x] 6. The result rules: a wrong test caps the obligation at INSUFFICIENT, also beside another covering test; a wrong obligation too.
  Accept: no order of failing, answering, dropping and passing gives READY at that automation commit; failures stay listed.
- [x] 7. Schema 17, and a coverage check that accepts a CONFLICT and keeps it as a question.
  Accept: the obligation's quote is checked again against the frozen text and the confirmed policies; the same question once; rows are
  final; permissions listed; a check without conflicts is stored as before.
- [x] 8. The plan: questions and answers in its body, approval blocked, the answer route.
  Accept: carried over to a new coverage check of the same commit; an open question or a wrong obligation blocks approval; a wrong test
  is never run, added or suggested; an approved plan is not changed; roles, replay, a lost race changes nothing, cross-tenant negative.
- [x] 9. The screens before a run: the conflict in the coverage list, the question with its choices in the plan.
  Accept: keyboard and screen reader; both texts; never green with an open question; nothing is lost when saving fails.
- [x] 10. The analyst says CONFLICT (agents service), with the policies' text; the AI confirmation names what is sent.
  Accept: a wrong second quote drops only that answer; CONFLICT wins over another answer on the same test.
- [x] 11. After a failure: an Author asks about one failed test, the agents service compares, the answer gives a new result.
  Accept: only an open failure of the newest result; at the commit it ran at; final once finished; the newest run decides; replay, roles,
  time-out, cross-tenant negatives; the pull request is told of the new result.
- [x] 12. The result screen, notices, browser journey, docs, full suites. Database copy to schema 17 and restart.
  Checked 2026-12-28: backend 1,328 of 1,334 pass (the other 6 are the backup and restore tests, which need PostgreSQL's client tools on
  this computer); agents suite, syntax and type checks pass; frontend 717 of 717; the verification browser journey 18 of 18. The other
  native browser suites were not run. Not tried with a real model or a real run.
