# Tasks: verification-plan (spec/verification-workflow/SPEC-verification-plan.md)

Design: a plan is one immutable record per version: canonical JSON (pins, lines, suites, environment check) plus its
digest, as a frozen set is; approvals are a second, insert-only table. Code builds it from the latest coverage check made
with AI; no model writes it. A change makes a new version. Approval is tied to the digest and re-reads the pull request's
and the automation repository's heads from GitHub.

Line actions, from the script status: COVERED → RUN (judged tests with no skip mark only); NEEDS_UPDATE → UPDATE
(mode extend or replace); MISSING → WRITE, or GAP when the obligation names no endpoint; NOT_CHECKED or NOT_CONFIRMED →
UNDECIDED (blocks approval). Xray case, separately: WRITE, UPDATE, none, or "not planned" when Xray was not read.

Schema 14 is not applied to the database copy until task 7. While building, the running copy is served without
auto-reload.

- [x] 1. Coverage keeps the list of tests it read (needed to add a test by name and to find the environment check):
      agents send it, Node stores it, schema 14. Verify: agents and backend coverage tests.
- [ ] 2. "Named by the policy": the policy check keeps each rule's verifier, check and severity (schema 14, empty for
      old rounds: "not recorded, check again"). Verify: agents and backend policy tests.
- [ ] 3. Plan rules, pure: build from coverage, apply an Author's changes, what blocks approval. Verify: unit tests.
- [ ] 4. Backend: schema 14 (plans and approvals), make / read / change / approve, stale detection, notices,
      permissions, cross-tenant test. Verify: backend tests.
- [ ] 5. Screen: the Verification plan section. Verify: component tests.
- [ ] 6. Browser suite, docs, full check. Verify: `verification-browser.py`, `npm run check`.
- [ ] 7. Database copy to schema 14, restart, the user's run on VP-184 (one more coverage check first).
