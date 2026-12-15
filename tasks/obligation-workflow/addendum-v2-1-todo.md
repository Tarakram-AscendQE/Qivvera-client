# Addendum V2.1: task list

Plan: [addendum-v2-1-plan.md](addendum-v2-1-plan.md). Specs: [spec/obligation-workflow/](../../spec/obligation-workflow/)
(`SPEC-review-notifications.md`, `SPEC-speculated-obligations.md`, `SPEC-obligation-quality.md`).
Branch `feat/obligation-workflow`. Every task: failing test first, then the code, then the verification below, then a local commit
(Co-Authored-By line). No push unless asked. A task that cannot meet its acceptance criteria is stopped and reported.

> **Change, 2026-12-15 (owner instruction, after S1–S9 were built):** the Speculator and the speculation Critic are now **one deep Critic agent**
> (step `agent.speculation_critic`) that raises the ideas and checks them in the same run. Tasks S7–S9 below are kept as they were written; where they
> say "Speculator" or "two steps", read "the first part of the Critic's one answer" and "one step". The older evaluations keep their two recorded
> steps (`agent.speculator`, `agent.speculation_critic`); the progress screen and the backend read both shapes. Commits `a3bd0bc` (agents),
> `0039e56` and `74f5487` (progress diagram and bundle), `113045d` (backend test).

## Commands used below

Run once per shell: `export PATH=/home/ascendqe-008/.nvm/versions/node/v22.23.5/bin:$PATH` (Node 22 is required; the default is 24).

| Short name | Command |
|---|---|
| **build** | `npm --prefix backend run build` (compiles the Express endpoints; backend tests need it) |
| **BT `<file>`** | `npm --prefix backend run build && cd backend && node scripts/with-postgres.mjs node --test test/<file>` (throwaway PostgreSQL in Docker, Qivvera's own script only) |
| **backend unit `<file>`** | `cd backend && node --test test/<file>` (no database) |
| **FT `<name>`** | `npm --prefix frontend test -- <name>` |
| **types** | `npm run typecheck` |
| **PT `<file>`** | `agents/.venv/bin/python -m pytest agents/tests/<file>` |
| **all** | `npm run check` (expect exactly the 6 known `pg_dump` failures on this machine: `operations-postgres` x5, `tenancy-adoption-postgres` x1) |
| **bundle** | `npm --prefix frontend run build` (rewrites `frontend/public/app.js`, committed on its own as `build(frontend): rebuild the served bundle`) |
| **native review** | the review suite in `backend/test/review-browser.py`, started the way `backend/test/run-browser-suites.py` starts it (Node 22 and `.venv-browser` on PATH) |

Note: **all** (and the backend `npm test` inside it) rebuilds `frontend/public/app.js`. Stage files by name in task commits so the
bundle is not swept in; commit the rebuilt bundle on its own at the checkpoints.

Sizes: XS 1 file, S 1 to 2, M 3 to 5 (the "files" lists include tests).

---

# Phase 1: review-notifications

### [x] N1: Widen the notification kinds (schema v7)
**Description:** New add-on schema file replaces the unnamed `CHECK` on `notifications.kind` with the full list, found by catalogue
lookup. Nothing else changes.
**Acceptance:**
- [ ] A fresh database migrates through v7; an existing v6 database upgrades; rows already in `notifications` survive.
- [ ] The table accepts `OBLIGATION_ACCEPTED`, `OBLIGATION_REJECTED`, `OBLIGATION_WITHDRAWN`, `SPECULATION_READY` and the four old kinds, and still rejects an invented kind.
- [ ] The ledger records version 7 with a checksum; v1 to v6 checksums are unchanged; a tampered v7 fails the start.
- [ ] `qivvera_web` still has only `SELECT, INSERT` and `UPDATE (read_at)` on the table; the agents login still cannot read it.
**Verify:** BT `evaluation-postgres.test.mjs`; BT `evaluation-roles.test.mjs`; **all** after.
**Dependencies:** none. **Files:** `backend/server/evaluation/schema-v7.sql` (new), `migration.mjs` (list and doc comment), `backend/test/evaluation-postgres.test.mjs` (plus any test that pins the ledger length). **Size:** S.

### [x] N2: Decisions and withdrawals notify, in the same transaction
**Description:** Add an optional `within(c, result)` to `transitionObligation`, run after the state change on the same transaction. For
`ACCEPT` and `REJECT` it tells the proposer; for `WITHDRAW` it tells every other Policy Authority. A new pure module builds the message
text (and the wording for a speculated obligation, and the wording of the existing submit notice).
**Acceptance:**
- [ ] Accept: the proposer gets exactly one `OBLIGATION_ACCEPTED` naming the obligation, the pull request, the criticality and a reason excerpt (200 characters). Reject: `OBLIGATION_REJECTED` with the reason.
- [ ] Withdraw: every active Policy Authority on the application except the actor gets exactly one `OBLIGATION_WITHDRAWN`; a refused withdrawal (wrong state, wrong person, evaluation closed) sends none.
- [ ] A forced failure of the notification rolls the decision or withdrawal back (a test trigger on `notifications` raises); a double click gives one decision and one notice.
- [ ] A proposer who is inactive or no longer holds a role on the application is skipped and the decision still saves; the actor is never notified of their own action.
- [ ] **The role check is done only for the new kinds** (a role-checked recipient lookup beside the shared `notify`). The shared helper's email branch checks only that the account is `ACTIVE`, and it stays that way, so who receives today's `CLARIFICATION_ASKED` and publish's `REVIEW_WAITING` does not change (tested: an existing recipient without a role still gets them).
- [ ] `REQUEST_CLARIFICATION`, submit and re-submit keep today's kinds and messages; a submit of a speculated obligation uses the speculated wording (unit-tested now, end to end in S6).
- [ ] Message text never exceeds 500 characters; title cut at 120, reason at 200, no cut inside a surrogate pair; newlines become spaces.
- [ ] Without the new argument `transitionObligation` behaves exactly as before: every existing workflow and legacy-route test passes **unchanged**.
- [ ] `within` really reaches the repository: the endpoint passes `repository.transitionObligation.bind(repository)` into `review.act`, and `bind` forwards extra arguments, so no wrapper change is expected; the rollback test above is what proves it.
- [ ] Cross-tenant negative test: a user of another application sees none of these notifications and gets 404 marking one read.
**Verify:** backend unit `notification-text.test.mjs`; BT `evaluation-review-http.test.mjs`; BT `workflow-http.test.mjs` (and the other existing workflow suites); **all**.
**Dependencies:** N1. **Files:** `backend/server/workflow-repository.mjs`, `backend/server/evaluation/notification-text.mjs` (new), `backend/server/evaluation/review.mjs`, `backend/test/notification-text.test.mjs` (new), `backend/test/evaluation-review-http.test.mjs`; `backend/api/endpoints/evaluations/review-evaluation-obligation.ts` only if the binding turns out to drop the argument. **Size:** M.

### [x] N3: The bell shows unread, and the page names the new kinds
**Description:** A small `NotificationBell` replaces the plain bell link. It reads the unread count from the existing
`GET /api/notifications`, refreshes on load, on every route change, when the tab becomes visible and after "Mark read" (no timer),
ignores answers for a previous session, and shows "9+" at most. The Notifications page gets labels for the new kinds.
**Acceptance:**
- [ ] No number for zero; "N" up to 9, "9+" beyond; the link's accessible name is "Notifications, N unread"; information is in text, not colour alone.
- [ ] Sign-out and session expiry clear the count; a late response from an old session never restores it.
- [ ] After "Mark read" the count falls without a reload; a route change refreshes it.
- [ ] Labels: "Accepted", "Rejected", "Withdrawn", "Speculation ready"; an unknown kind still renders with its raw kind.
- [ ] Strict CSP unchanged (no inline style); the bell appears only where it does today (`obligationWorkflow` on).
**Verify:** FT `NotificationBell`; FT `shell-parts`; FT `notifications`; **types**.
**Dependencies:** N2 (kinds exist; the UI itself needs only N1). **Files:** `frontend/src/app/NotificationBell.tsx` (new), `Frame.tsx`, `main.tsx`, `frontend/src/registration/NotificationsPage.tsx`, `frontend/src/app/NotificationBell.test.tsx` (new; plus `shell-parts.test.tsx`). **Size:** M.

### [x] N4: Native path and documentation
**Description:** First measure whether `review-browser.py` passes today. Then extend it: the Authority sees the badge after the Author
submits; accepts one and rejects another; withdraw one; the Author sees the badge and both decision notices; the Authority sees the withdrawal notice.
**Acceptance:**
- [x] The baseline result of the review suite today is recorded in the commit message (pass or fail and where).
- [x] The extended suite passes against the current screens, or the stale step it stops at is fixed and named.
- [x] `docs/obligation-workflow.md` has the full two-way notification table; `DESIGN.md` mentions the bell count.
**Verify:** native review; FT `registration`; **all**.
**Dependencies:** N3. **Files:** `backend/test/review-browser.py`, `backend/test/review-browser-fixture.mjs` (if needed), `docs/obligation-workflow.md`, `DESIGN.md`. **Size:** M.

### [x] Checkpoint 1: notifications done (engineering gate passed)
- [x] **all** green apart from the 6 known failures; **types** clean; native review result stated honestly.
- [x] **bundle** rebuilt and committed on its own.
- [ ] Review with the owner before phase 2. (Reported in chat; the owner has not yet reviewed. Phase 2 proceeds under the standing "continue, ask on real doubts" instruction.)

---

# Phase 2: speculated-obligations

### [x] S1: The submit transition can run inside another transaction (risk first)
**Description:** Extract the body of `transitionObligation` into an in-transaction core, `transitionIn(c, id, input, actor)`, and make
the public method call it inside its own transaction. No behaviour change. The atomic submit (S6) needs it.
**Acceptance:**
- [x] Every existing workflow, resolution and evaluation test passes **unchanged**.
- [x] A new test runs create-obligation, `SUBMIT` and a second write in one transaction and shows that a failure at the end leaves no obligation and no state change.
- [x] Error codes, statuses and messages of all actions are identical to before.
**Verify:** BT `workflow-http.test.mjs` and the other workflow suites; BT `evaluation-review-http.test.mjs`; **all**.
**Dependencies:** N2. **Files:** `backend/server/workflow-repository.mjs`, one new focused test file. **Size:** S.

### [x] S2: Storage for speculated obligations (schema v8)
**Description:** New table `speculated_obligations` with its CHECKs and a trigger that makes final statuses immutable; widen
`obligation_details.origin` with `SPECULATED`; grants and revokes.
**Acceptance:**
- [x] Table fields, lengths and rules exactly as the spec's data model (Critic reason, concern and checked text included; dropped rows carry who and why).
- [x] `SUBMITTED`, `DISMISSED` and `DROPPED` rows cannot change (trigger test); `PROPOSED` can only move to `SUBMITTED` or `DISMISSED`.
- [x] `SPECULATED` is accepted for `origin` with no candidate; `GENERATED` still needs one; `MANUAL` unchanged.
- [x] `qivvera_web` has the grants it needs and no more; the agents login cannot read or write the table (permission test).
- [x] An existing v7 database upgrades; all earlier checksums unchanged.
**Verify:** BT `evaluation-postgres.test.mjs`; BT `evaluation-roles.test.mjs`; **all**.
**Dependencies:** N1. **Files:** `schema-v8.sql` (new), `migration.mjs`, `permissions.sql`, `agents-permissions.sql`, `evaluation-postgres.test.mjs`. **Size:** M.

### [x] S3: The agents service can save kept and dropped ideas
**Description:** Internal route `POST /internal/evaluations/:id/speculations` (service token, once per evaluation, evaluation must be
`ANALYSING`). One transaction validates and stores kept ideas `PROPOSED` and dropped ones `DROPPED` with who dropped them and why.
The **publish** step (owner decision 2026-12-15) writes one `SPECULATION_READY` notice to the requester, in the same transaction as the
existing "drafts are ready" notice, only when at least one idea is `PROPOSED`. Saving itself sends nothing.
**Acceptance:**
- [x] Strict body validation (no extra fields, caps: at most 10 kept, text lengths, basis facts must be this evaluation's facts); a model text can never set status, role or criticality.
- [x] A second call for the same evaluation saves nothing and answers what exists (`alreadySaved: true`; the spec's "a repeat returns what exists", so a resumed run cannot double-save); a wrong or missing service token fails closed; an evaluation of another tenant is 404.
- [x] The notice is sent by publish and only when at least one idea is `PROPOSED`; none for zero kept, a failed or switched-off step, or a failed publish (tested: a publish that fails leaves no notice).
- [x] The existing "drafts are ready" notice and publish's other behaviour are unchanged.
- [x] Event `SPECULATION_SAVED` records counts (not text).
- [x] The agents login still has no database access (route only).
**Verify:** BT `agents-store-http.test.mjs`; **build**; **types**; **all**.
**Dependencies:** S2, N1. **Files:** `backend/api/endpoints/internal/speculations-save.ts` (new), `backend/api/routes.ts`, `backend/server/evaluation/agents-store.mjs`, `backend/server/evaluation/publish.mjs`, `backend/test/agents-store-http.test.mjs`, `backend/test/evaluation-agents-fixture.mjs`. **Size:** M.

### [x] S4: The review read carries the speculations
**Description:** `GET /api/evaluations/:id/review` gains `speculations` and `speculation: { state }` (`DONE`, `FAILED`, `OFF`,
`NOT_IN_THIS_EVALUATION`), and each speculated obligation gains its `speculation` detail. Readable by every role with read access.
**Acceptance:**
- [x] `PROPOSED` ideas never appear among `obligations`, in any count of "drafts", or in the Policy Authority's queue or notices.
- [x] Old evaluations return `NOT_IN_THIS_EVALUATION`; a failed or switched-off step returns `FAILED` or `OFF`, never an empty "done". (State comes from records only: the `SPECULATION_SAVED` event, else the latest speculation step rows; an idea is listed only when the state is `DONE`.)
- [x] Dropped ideas are listed with who dropped them and why; nothing hidden from audit.
- [x] With no speculation data, today's payload differs only by the additive empty fields.
- [x] Cross-tenant negative test passes.
**Verify:** BT `evaluation-review-http.test.mjs`; BT `evaluation-http.test.mjs`; **all**.
**Dependencies:** S3. **Files:** `backend/server/evaluation/review.mjs`, `backend/test/evaluation-review-http.test.mjs`, `backend/test/evaluation-agents-fixture.mjs`. **Size:** S.

### [x] S5: An Author dismisses an idea
**Description:** `POST /api/evaluations/:id/speculations/:sid/dismiss {reason}`: Author only, evaluation in review, idea `PROPOSED`,
reason 10 to 2000 characters. Records who and why; creates no obligation and no notice to anyone else.
**Acceptance:**
- [x] Role matrix: Author ok; Policy Authority, Viewer, signed out refused with the existing codes.
- [x] A second dismiss or a dismiss after a submit gives `SPECULATION_NOT_PROPOSED` 409; closed evaluations give `EVALUATION_NOT_IN_REVIEW`.
- [x] The idea row is final afterwards (trigger) and the event log records it.
- [x] Cross-tenant negative test passes.
**Verify:** BT `evaluation-review-http.test.mjs` (or a new `evaluation-speculation-http.test.mjs`); **build**; **all**.
**Dependencies:** S4. **Files:** `backend/api/endpoints/evaluations/dismiss-speculation.ts` (new), `routes.ts`, `backend/server/evaluation/speculation.mjs` (new), `service.mjs`, the test. **Size:** M.

### [x] S6: An Author submits an idea to the Policy Authority (atomic)
**Description:** `POST .../speculations/:sid/submit {note}`: one transaction locks the evaluation and the idea, checks the role and the
state, creates the obligation through today's obligation code with the **Author as proposer** (source reference
`qivvera-speculation:<id>`, criticality MEDIUM), submits it with `transitionIn`, marks the idea `SUBMITTED`, notifies the Policy
Authorities and writes the event.
**Acceptance:**
- [x] One obligation, one notification batch and one event, even with two parallel calls (the second gets 409).
- [x] The obligation is `SPECULATED`, in review, with the Author's note, and carries the Critic's reason, concern and checked text; no fact, citation or `obligation_facts` row exists for it.
- [x] A submit on a stale revision is refused and rolls everything back; a failure at any step leaves nothing behind.
- [x] The Policy Authority's notice says it was speculated by an agent with no evidence and who submitted it; their accept or reject later notifies the Author in the speculated wording; a person who is also a Policy Authority cannot decide on what they submitted.
- [x] Withdraw then submit again keeps the marking and creates no second obligation; the idea row stays `SUBMITTED`; the freeze is blocked while it is a draft.
- [x] Role matrix and evaluation-state matrix; cross-tenant negative test.
**Verify:** BT `evaluation-speculation-http.test.mjs`; BT `evaluation-review-http.test.mjs`; BT `evaluation-freeze-http.test.mjs`; **all**.
**Dependencies:** S1, S4, N2. **Files:** `submit-speculation.ts` (new), `routes.ts`, `speculation.mjs`, `service.mjs`, the test. **Size:** M.

### [x] Checkpoint 2: backend complete
- [x] **all** green apart from the 6 known failures; **types** clean; the speculation switch is not involved yet (fixtures post ideas directly).
  Measured on commit `3a9400d` (backend code identical to `f918323`): `check-syntax` passes; backend build and typecheck clean; frontend typecheck
  clean; frontend tests 468 of 468 (the one earlier failure, `registration-page` "Xray as optional", is a 5 s timeout that happens only while the
  backend suite loads the machine; alone it passes); backend suite 1117 tests, 1111 pass, 6 fail, exactly the known `pg_dump` ones
  (5 in `operations-postgres`, 1 in `tenancy-adoption-postgres`). The whole agents suite (`npm run test:agents`, real PostgreSQL and Neo4j) also
  passes on this commit: 168 passed, which is the baseline S8 must keep.
- [x] Walk the flow by hand in the test fixture: ideas saved, read, one dismissed, one submitted, accepted, notices correct.
  Covered by `evaluation-speculation-http.test.mjs` (dismiss ×4, submit ×5: the Policy Authority is told, its accept tells the Author) with
  `evaluation-review-http.test.mjs` and `agents-store-http.test.mjs` for save and read. Not a hand walk in a browser: the UI does not exist yet (S10 to S12).

### [x] S7: Agent answer shapes, prompts and pure checks
**Description:** Strict `SpeculationIdeas` and `CriticVerdicts` models; the Speculator and Critic prompts (all inputs are untrusted data;
the Critic must say what it looked at and never claim a source it did not read); a pure module for duplicate folding, the cap of 10, and
"exactly one verdict per idea, a missing one is DROP not assessed".
**Acceptance:**
- [x] Extra fields, a confidence number, a citation field, an unknown verdict, more than 10 ideas or an over-long text are rejected (`OutputInvalid`).
- [x] Duplicates of a candidate or of another idea (case and spacing folded) are dropped by `CODE` with a reason; KEEPs are capped by suggested severity then order; dropped counts are recorded.
- [x] The existing `validate` prompt and schema are byte-identical.
**Decision made while building:** an idea that names an F-label the run never had is not saved at all (it is counted in `notKept` with its title), as the Writer does for a candidate, instead of failing the whole attempt. A verdict for an idea the Critic was not shown is ignored and counted; two verdicts for one idea drop it by CODE.
**Verify:** PT `test_speculation.py`; PT `test_runner_rules.py`.
**Dependencies:** none (pure). **Files:** `agents/qivvera_agents/outputs.py`, `prompts.py`, `speculation.py` (new), `agents/tests/test_speculation.py` (new). **Size:** M.

### [x] S8: Two new steps, non-fatal and fail-closed, with a switch
**Description:** `agent.speculator` (no tools) and `agent.speculation_critic` (the lenses' read-only tools, at most 50 calls, 3 attempts)
run after `validate` and before `publish`. If either step fails or `QIVVERA_SPECULATION_ENABLED` is not on, nothing is saved as
`PROPOSED`, the step state is recorded, and the evaluation still publishes. The result goes to S3's route.
**Acceptance:**
- [x] Happy path with fake models: ideas, verdicts, posted body matches S3's contract.
- [x] Speculator fails 3 times, Critic fails 3 times, invalid JSON, a missing verdict, switch off: the evaluation still reaches publish and nothing is shown to the Author as kept.
- [x] A resumed run reuses finished speculation steps and does not call the models again; a failed speculation step does not turn a resumed run into `FAILED`.
- [x] The Critic only gets read-only tools; no key or secret appears in a log, an event or the posted body.
- [x] With the switch off every existing agents test passes unchanged.
- [x] **Nothing the Critic fetches becomes evidence for the set.** Its tool calls go through the same ledger as every agent's (recorded with its step key); first confirm exactly what is written to `tool_calls` and `evidence_items` for the Critic's step. Then test that none of it appears in any fact, citation, obligation, evidence listing or quality figure, and that no fact or citation can point at it. If a page lists evidence per evaluation, that listing marks or excludes the Critic's step.
**Verify:** PT `test_runner.py`; PT `test_runner_rules.py`; the whole agents suite (`agents/.venv/bin/python -m pytest agents/tests`).
**Dependencies:** S3, S7. **Files:** `agents/qivvera_agents/runner.py`, `config.py`, `agents/tests/test_runner.py`, `test_runner_rules.py` (and `backend_client.py` if a helper is needed). **Size:** M.

**Decisions made while building (all additive; the existing prompts, schemas and tests are unchanged):**
- **Leads.** The Speculator is told the claims the lenses could not quote. The agents service has no database login, so a new read-only internal
  route `POST /internal/evaluations/:id/leads/list` returns the `DROPPED_CITATION` flag texts (cross-tenant case added to the route list; at most 30
  leads of 500 characters reach the model). A step output key would have lost them on a resumed run.
- **Evidence ledger, confirmed.** `evidence_items` has no step column; each tool call is recorded in `tool_calls` with its step key and the evidence ids it
  produced. So the Critic's reads do get an `E` label in the evaluation's ledger, and the step key is only on its tool calls. No page lists evidence per
  evaluation: it is reached only through a fact's citations (`review.mjs`, `freeze.mjs`). **Guard added in the backend:** evidence that tool calls show
  only `agent.speculation_critic` produced is not found by `evidence/lookup` and `facts/save` refuses a citation of it (`CITATION_INVALID`). What a lens
  also fetched stays citable. Both halves are mutation-checked. The quality figures (Q1) are counted from facts' citations, so they cannot move.
- **Switch.** `QIVVERA_SPECULATION_ENABLED` is `true` or `false`, on when not set (spec Q9); any other value stops the service from starting. A `Deps` built
  without saying gets `speculation=False`, so every earlier test runs unchanged. Off: both steps recorded `SKIPPED`, failure code `SWITCHED_OFF`; a step
  that already finished is not overwritten by a SKIPPED row, and a fourth resume (attempts used) is tolerated.
- **Not critical.** One graph node runs both steps; `StepFailed` is caught there and a `SPECULATION_NOT_VALIDATED` event says so. `EvaluationGone` still
  stops the run. A Speculator or Critic that fails three times is not retried on resume and does not fail the run.
- **No "skipped for no facts".** The spec's "no facts and no summary" case cannot happen: the Change Analyst's summary is required (1 to 4000 characters).
- **No idea to critique.** If the Speculator answers `{"ideas": []}`, or code drops every idea, the Critic is not asked; the empty (or all-dropped) result
  is still saved once, so the page says "none kept", not "not validated".
- **Size.** The ideas are kept in the step ledger (output limit 200 000 characters); over 150 000 fails the attempt with a retry hint.
- **For S10 and S14.** The review payload's `speculation.reason` can now be `SWITCHED_OFF` (state `OFF`) or a failure code (state `FAILED`): S10 words them.
  S14 documents the switch, `leads/list` and the evidence guard (in `docs/obligation-workflow.md`, which holds someone else's uncommitted edit: look
  at it first).
**Measured:** 191 agents tests pass (168 before; 23 new: 18 in-memory, 5 against PostgreSQL). Mutations that each failed a test: critical steps, switch ignored,
duplicate screen skipped, leads not given, lookup guard removed, facts guard removed, shared item treated as critic-only.

### [x] S9: The pipeline picture shows the two steps
**Description:** Labels, plain-language "doing" text and edges for the two new steps; a step that is absent (switched off) or failed
displays as such and never as an error of the whole run.
**Acceptance:** [ ] graph has `validate → speculator → critic → publish`; [ ] absent steps do not break the layout; [ ] existing pipeline tests pass.
**Verify:** FT `pipeline-model`; FT `evaluation-pages`; **types**.
**Dependencies:** S8. **Files:** `frontend/src/registration/pipeline-model.ts`, `pipeline-model.test.ts`, `EvaluationPage.tsx` (only if it needs the labels). **Size:** S.

**Built:** the model draws `validate → Raise ideas → Check the ideas → publish` (plain words; the existing no-jargon test covers them). They are drawn while
the run is live and whenever one has a row; an evaluation that is over and never had one (older than the feature) has no such boxes. A step switched off
says "Switched off"; a failed one says "Failed · attempt 3 · run continued" with a dashed outline, and the one that never ran says "Not run". An optional
step that failed counts as finished and one that never ran in a finished run is left out of "Steps n / m", so a finished run never looks unfinished. `Pipeline`
gains `live` and each node `optional`. The flow has nine columns when they are drawn (less gap, and it stacks below 1500 px instead of 1240 px); checked
in Chromium with the real stylesheet at 1700 px (no overlap) and 1400 px (stacked). No change to `EvaluationPage.tsx`.
**Measured:** frontend 477 of 477 (468 before, 9 new: 6 model, 3 page); types clean; three mutations each failed a test (always drawn, never-run counted,
failed not counted). The bundle (`frontend/public/app.js`, `theme.css`) is rebuilt at the checkpoint, not here.

### [ ] Checkpoint 3: agents done
- [x] Whole agents suite and **all** green apart from the known 6; an evaluation with fake agents runs to review with ideas saved.
- [ ] Review with the owner.

**Measured on `c2c654b`** (S8 + S9 code in `3014d37`, `52152f5`, `b86d236`; the end-to-end test in `e35d9b4`; the rebuilt bundle in `c2c654b`; tree clean
apart from the owner's own uncommitted `docs/obligation-workflow.md`, which I did not touch). `npm run check`: syntax, backend and frontend typecheck clean;
frontend **477 of 477** (45 files); backend **1119 tests, 1113 pass, 6 fail**: exactly the six known environment failures (5 in `operations-postgres`, 1 in
`tenancy-adoption-postgres`; this machine has no `pg_dump`: `spawn pg_dump ENOENT`). `npm run test:agents`: **193 passed** (191 after S8, +2 here).
The two new tests run the fake agents through the backend's real publish route: the evaluation ends `AWAITING_REVIEW` with one draft and no speculated
obligation, the ideas are saved (`Links expire` PROPOSED, `Vague` DROPPED by the Critic) and `SPECULATION_SAVED` precedes `PUBLISHED`; the requester gets
`SPECULATION_READY` only when an idea is kept. Mutation: switching the notice off made the notice test fail.

### [x] S10: The "Agent-Speculated Obligations" section (read)
**Description:** New `SpeculationSection` under the main list and above "Add obligation": intro text, one card per kept idea
(title, statement, suggested severity, Why the Critic kept it, the Critic's concern, What the Critic checked, What would confirm it,
collapsed Why it was raised), the collapsed read-only "Dropped by the Critic or code (N)" list, and the four states ("not
validated", "none kept", "N kept", "not in this evaluation").
**Acceptance:**
- [x] All model text is rendered as text and labelled "AI opinion. Not evidence. Not checked against any source."
- [x] Dashed outline, "No evidence" pill, never green; headings and regions named for screen readers; works with keyboard only.
- [x] Non-Authors and closed evaluations see it read only.
**Verify:** FT `review-ui`; FT `review-page`; **types**.
**Dependencies:** S4. **Files:** `SpeculationSection.tsx` (new), `review-model.ts`, `ReviewPage.tsx`, `frontend/static/theme.css`, `review-ui.test.tsx`. **Size:** M.

**Built:** `SpeculationSection.tsx` (new) under the main list and above "Add an obligation", fed by `speculationView(data)` in `review-model.ts`
(also new there: `Idea`, `SpeculationState`, `speculationWhy`, `droppedByWords`). A payload with no `speculation` (an older server, every earlier
test) draws nothing. Not validated (OFF or FAILED) draws no idea at all, even if the payload carries one, and says why in words plus the code.
Cards use a definition list for the four Critic fields, a "No evidence" pill and the AI-opinion line (words, not only colour), a dashed outline and
neutral tones, never green. "Why it was raised" and a second fold, **"What submitting it would create"** (verification, acceptance criteria,
what it affects), are disclosure buttons (`aria-expanded`, `aria-controls`, content `inert` while folded). The second fold is my addition beyond the
spec's card list: an Author should see what they would be vouching for before S11 lets them submit it; say if you would rather drop it.
"Already handled (N)" and "Dropped by the Critic or code (N)" are native `<details>`, read only. Someone who is not an Author, or a closed
evaluation, gets "You can read these. Only an Author can act on them, and only while the evaluation is in review."; the section has no action
buttons yet (S11). Plain CSS, entrance motion on `.rv-page` so the existing reduced-motion rule stops it. Looked at in Chromium with the real
stylesheet (light and dark, 1280 and 375 px, no sideways scroll). **Measured:** frontend **495 of 495** (477 before: 5 model, 13 page); types clean;
four mutations each failed exactly one test (fold not `inert`, green pill, model text as HTML, read-only note removed). Bundle is rebuilt at the checkpoint.

### [x] S11: Submit and dismiss from the section
**Description:** Inline forms: **Submit to Policy Authority** (note, at least 10 characters, "Why is this valid and relevant?") and
**Dismiss** (reason, at least 10 characters). Buttons name the item for screen readers. After a submit the new obligation takes focus
and a status line says so; after a dismiss focus moves to the next card.
**Acceptance:**
- [x] Validation messages; a double click sends one request; an obsolete response (route, record, revision or session changed) cannot move focus, close a newer form or change the target.
- [x] A refused action shows the server's message and leaves the idea in place.
**Verify:** FT `review-ui`; FT `review-page`; **types**.
**Dependencies:** S5, S6, S10. **Files:** `SpeculationSection.tsx`, `ReviewPage.tsx`, `review-model.ts`, `review-ui.test.tsx`. **Size:** M.

**Built:** each kept card has **Submit to Policy Authority** and **Dismiss** (only for an Author while the evaluation is in review; the visible words are
inside the accessible name: "Submit to Policy Authority: <title>"). A click opens an inline form in the card (focus goes into it; Cancel closes it and
returns focus to the button), with the label "Why is this valid and relevant?" or "Why dismiss it?", the same 10-character meter and hint as the decision
panel (counted after trimming), the action off until it is long enough, and the trimmed text sent as `note` / `reason`. The meter goes brand blue, not green,
here. The page owns the request (`actOnIdea` in `ReviewPage.tsx`): one request at a time for the whole page (a ref plus `busy`, so a double click sends one and
every other action is off meanwhile), then a reload. After a submit: filter back to All, the new obligation is picked and its heading takes focus, the status line
says `"<title>": submitted to the Policy Authority. It is now in the list.`; after a dismiss: focus goes to the next card still waiting, else to the section
heading (`"<title>": dismissed. Next: "<next>".`). A refusal shows the server's message in an alert inside the card and leaves the idea and the typed words; on
a 409 the page re-reads first, and if the idea is no longer waiting (another Author got there first) the message goes to the top of the page and the idea is
shown under "Already handled". A session that ended says nothing and changes nothing. An answer that arrives after the page has gone (another review opened)
changes no focus, no status, and does not even re-read the old review (`alive` ref). A failed reload after a successful write says it was done but the page
could not reload. **Measured:** frontend **505 of 505** (495 before, 10 new); types clean; eight mutations each failed a test (no in-flight ref, no alive check,
focus always to the heading, refusal not shown, no 409 re-read, form takes no focus, untrimmed text, other cards left enabled). Looked at in Chromium with all
five real stylesheets. Bundle at the checkpoint.

### [x] S12: A submitted idea in the list and detail
**Description:** A **Speculated** pill and filter in the rail; the detail pane shows "No evidence cited", the Critic's reason, concern and
checked text, why it was raised, what would confirm it and the Author's note, instead of the Facts panel; the decision panel warns the
Policy Authority that nothing supports it.
**Acceptance:** [ ] accessible name includes "speculated, no evidence"; [x] never green; [x] hand-made and agent obligations look as before; [x] decisions work as today.
**Verify:** FT `review-ui`; FT `review-model`; **types**.
**Dependencies:** S11. **Files:** `ReviewSummary.tsx`, `ObligationDetail.tsx`, `DecisionPanel.tsx`, `review-model.ts`, `review-ui.test.tsx`. **Size:** M.

**Built:** an obligation whose `origin` is `SPECULATED` is marked in the rail (a dashed "Speculated" tag, and the row's words end "speculated, no evidence"), in the
progress cells (hatched, name ends ", speculated, no evidence") and by a **Speculated N** filter chip that appears only when there are some (the filter value is
the origin, not a review state, in `applyFilter`). The detail pane replaces the facts panel with `SpeculatedBasis.tsx`: "No evidence cited", the AI-opinion line,
the Critic's reason, concern, checked text, what would confirm it, why it was raised, and the Author's note with name and date, all text from the idea's immutable
row (the payload's `obligation.speculation`, which S4 already sends); the header gets "Speculated" and "No evidence" tags and says "Speculated by the agents,
submitted by <Author>". The Policy Authority's decision panel shows "No evidence supports this obligation. Accept it only if you are setting this rule on purpose,
and say why.", tied to the Accept button with `aria-describedby`; the three decisions send exactly what they send today. The four Critic fields now come from one
shared `CriticSays` (the S10 card uses it too). Hand-made and agent obligations are unchanged. **Reading of "never green":** the speculated *markings* (tags, cells,
chip, warning) are never green; the obligation's own state pill still turns "Accepted" green once an Authority accepts it, because that is its state, not its basis.
**Measured:** frontend **512 of 512** (505 before: 1 model, 6 page); types clean; eight mutations each failed a test (facts panel still drawn, no warning link on
Accept, warning for everyone, rail name without the words, cell name without the words, filter treated as a state, tag coloured green, note dropped). Looked at in
Chromium with the real stylesheets (light 1280 px, dark 375 px). **Noticed, not touched:** at 375 px the decision buttons row (Accept / Ask / Reject) overflows to the
left edge in the existing decision panel, for every obligation; not caused by this work.

### [x] S13: Freeze, frozen page and export carry the speculation (body v2)
**Description:** Frozen body `kind` becomes `qivvera.frozen-obligation-set/v2` with `origin`, the Critic's reason, concern and
checked text, the original reasoning and the Author's note, and the counts of ideas kept but never triaged. Old v1 sets still read and verify.
**Acceptance:**
- [x] The digest covers the new fields; a tampered body fails the page's verification; a v1 set still verifies and renders.
- [x] Ideas still `PROPOSED` at freeze stay `PROPOSED` forever and are counted, never blocking the freeze.
- [x] Frozen page and JSON export show the speculative marking and reasoning.
**Verify:** BT `evaluation-freeze-http.test.mjs`; FT `frozen`; **types**; **all**.
**Dependencies:** S6, S12. **Files:** `backend/server/evaluation/freeze.mjs`, `frontend/src/registration/FrozenSetPage.tsx`, `evaluation-freeze-http.test.mjs`, a frontend test, `spec/obligation-workflow/DATA-MODEL.md`. **Size:** M.

**Built:** new sets are body `qivvera.frozen-obligation-set/v2` (`freeze.mjs`). Each obligation item gains `speculation`: `null`, or for an `origin: SPECULATED` one
`{ ideaId, criticReason, criticConcern, criticChecked, reasoning, toConfirm, note, submittedBy, submittedAt }` read from the idea's immutable row; the body gains
`speculation: { untriaged }` (kept ideas still `PROPOSED`). Everything sits inside the digest. Freezing is refused with `409 SET_INCONSISTENT` if an obligation is marked
speculated with no idea behind it (fail closed; the set would claim a basis nobody recorded). Ideas still proposed never block the freeze and stay proposed; the
submit and dismiss routes refuse them afterwards (`EVALUATION_NOT_IN_REVIEW`). v1 sets are read and verified exactly as before (digest from the stored body, whatever
its kind). The frozen page marks a speculated obligation (dashed "Speculated" and "No evidence" tags) and folds "What it rested on: no evidence" (AI-opinion line, the
Critic's four fields, why it was raised, the Author's note with name and date); it says how many kept ideas were never triaged (only when there were some); the freeze
panel on the review page says beforehand how many will be recorded as untriaged and does not stop the freeze. The JSON export is the same body. `DATA-MODEL.md` has a
"Frozen body versions" table. **Measured:** backend `evaluation-freeze-http` **9 of 9** (4 before, 5 new: v2 body and digest coverage, a proposed idea does not
block and stays proposed, no ideas still gives v2 with a zero count, v1 and a mismatched digest, the fail-closed case); frontend **517 of 517** (512 before, 5 new);
types clean. Mutations each failed a test: backend (untriaged count dropped, fail-closed guard removed, Author's note not frozen), frontend (no untriaged note, marking
on every origin, no freeze-panel note, Author's note dropped). **Honest note:** two of the five backend tests (a proposed idea does not block; v1 and a mismatched digest
read) passed before the change, because they guard behaviour that already held; the other three were red first. The full backend gate runs at Checkpoint 4.

### [x] S14: Native path, documentation and the recorded decision
**Description:** Extend `review-browser.py` (the stand-in agents emit ideas): the Author sees the section, dismisses one, submits one
with a note; the Authority sees the speculated item and its reasoning, accepts it; the Author is told; freeze; the page shows the
marking. Update `docs/obligation-workflow.md`, `DESIGN.md`, and record the decision in `docs/blueprint/PLAN.md`.
**Acceptance:** [ ] native review passes (or its stale step is named); [ ] docs say plainly that a Critic's keep is an opinion, not evidence; [ ] PLAN decision recorded with the next free P-number.
**Verify:** native review; **all**; **bundle** in its own commit.
**Dependencies:** S13. **Files:** `backend/test/review-browser.py`, `review-browser-fixture.mjs`, `docs/obligation-workflow.md`, `DESIGN.md`, `docs/blueprint/PLAN.md`. **Size:** M.

**Acceptance (checked):** [x] native review passes (13 checks, 34 s, Chromium, real HTTP and PostgreSQL); [x] docs say plainly that a Critic's keep is an
opinion, not evidence (`docs/obligation-workflow.md`, `DESIGN.md`, P-38); [x] the decision is recorded as **P-38** (P-35 to P-37 already exist in
`spec/obligation-workflow/ARCHITECTURE.md`).
**Built:**
- **Native path.** The stand-in agents save three kept ideas and one dropped one through the real `agentsStore.saveSpeculations` (the same validation as the
  internal route; it needs `tenant: 'test'`) before the real publish. The journey: the Author sees the section (3 kept, "No evidence" x3, the AI-opinion
  line, 1 dropped); a nine-character reason keeps Dismiss disabled; dismisses one; submits one with a note and it appears in the list in review, marked
  speculated, with the Critic's words and the note instead of facts and no Accept button; the Authority's notice says it has no evidence; the Authority
  reads the Critic's words, sees the warning as Accept's accessible description, accepts it; the Author's notice reads "Your speculated obligation ... was
  accepted"; the freeze panel says one idea was never triaged; the frozen page tags the obligation and says so; the downloaded body is v2 with
  `speculation: {untriaged: 1}`, the note and the Critic's reason on that obligation only, and the digest matches. Bell counts changed by the two publish notices
  and the new submission (Author 1 to 2, Authority 3 to 4).
- **Docs.** `docs/obligation-workflow.md` (agents: the two steps, the switch, `leads/list`, the save route, the evidence guard; review: the section, the routes
  and errors, the notices, body v2, `SET_INCONSISTENT`, the file names), `DESIGN.md` (the section, the marks, focus and motion), `docs/blueprint/PLAN.md` (P-38).
  **File names reconciled:** the spec says `speculations.mjs` / `speculations-http.test.mjs`; the built files are `speculation.mjs` and
  `evaluation-speculation-http.test.mjs`. The docs use the built names.
- **Someone else's edit** to `docs/obligation-workflow.md` (the Q7 / P-37 rewording) is still uncommitted. I committed only my hunks, by staging the HEAD text plus
  my edits, so that edit stays in the working tree exactly as it was.
- **Bundle** rebuilt and committed on its own (`612a270`, before this commit).

### [x] Checkpoint 4: speculated obligations done (measured on `5a6e227`)
- [x] With the switch off, existing review, freeze and agents behaviour is unchanged. Since `24ea6a9^` the only changed lines in existing tests are import widenings and lists that
  gained an entry (the route list gained `/leads/list`, the table list `speculated_obligations`, the ledger versions 1 to 8, the agents-login refusal list); no agents test file
  was modified; no assertion was weakened. The agents suite's switch-off tests record both steps SKIPPED.
- [x] Success criteria (speculation spec section 12), each with its proof: **1** the switch-off and older tests above, plus `review HTTP / speculation state`; **2** `submit HTTP / only an Author...`
  (Authority, Viewer, no role, signed out) and `POSTGRES evaluation / v8 ... SPECULATED`; **3** `two submits at the same moment give one obligation, one notice and one event` and
  `a failure at any step leaves nothing behind`; **4** the review detail, `freeze HTTP / ...body v2...`, the frozen-page tests, and the native path (the digest-checked download);
  **5** `review HTTP / speculation: ... none is an obligation` and the native Authority bell (4 notices, none for ideas nobody submitted); **6** `agents store HTTP / what only the
  speculation Critic read is never found by label and never cited`; **7** the agents runner tests (Speculator fails, Critic fails, invalid JSON, missing verdict, switch off) and the
  four panel states in `review-page.test.tsx`; **8** `agents store HTTP / speculations: kept and dropped ideas...` and the v8 CHECK-constraint test; **9** the cross-tenant route lists in
  `evaluation-http.test.mjs` (`/speculations`, `/leads/list`, dismiss, submit) and `SELECT * FROM speculated_obligations` refused to the agents login in `indexing-postgres.test.mjs`.
- [x] Full gate: syntax, typecheck, frontend typecheck and tests; backend **1118 of 1124 pass, 6 fail**, exactly the known `pg_dump ENOENT` ones (5 in `operations-postgres`, 1 in
  `tenancy-adoption-postgres`); agents **193 of 193**.
- [ ] Review with the owner before phase 3. **(The owner's, not ticked.)**

---

# Phase 3: obligation-quality

### [x] Q1: The strength rule and the measures (pure code)
**Description:** First read what the policy lens can query, and record whether `GRAPH_RESULT` can be told apart (rule `strength/v1`).
Then write `quality.mjs`: `strengthOf` and `computeQuality` with no database access.
**Acceptance:**
- [ ] The answer about the policy lens graph is written into the spec's Q2 note and the rule comments.
- [ ] Strength and every figure are counted from **facts and their citations only**, never from raw `evidence_items` or `tool_calls` (a test adds ledger rows from a speculation step and the figures do not move).
- [ ] Table-driven tests for every evidence kind, mixed facts, manual and speculated items, every measure with zero, one and many; the speculation funnel sums (`raised = droppedByCode + droppedByCritic + kept`, `kept = submitted + dismissed + untriaged`); no `NaN`; deterministic output; "speculation is never in an evidence numerator" as an explicit property.
**Verify:** backend unit `quality.test.mjs`.
**Dependencies:** none (S-phase types only). **Files:** `backend/server/evaluation/quality.mjs` (new), `backend/test/quality.test.mjs` (new). **Size:** S.

### [x] Q2: The card in the review payload
**Description:** A loader gathers the rows in the existing read transaction; the review payload gains `quality`, and each obligation
gains `strength` and `origin`.
**Acceptance:**
- [ ] Counts equal what a person counts from the listed obligations, facts and flags (cross-check test), and the loader never reads raw `evidence_items` except through a fact's citation.
- [ ] Viewers can read it; another tenant cannot (negative test); existing review behaviour and errors unchanged; no new route.
- [ ] A large evaluation (60 candidates) uses a fixed number of queries.
**Verify:** BT `evaluation-review-http.test.mjs`; **all**.
**Dependencies:** Q1, S4. **Files:** `quality-load.mjs` (new), `review.mjs`, `evaluation-review-http.test.mjs`. **Size:** M.

### [x] Q3: Writer "changes it addresses", backend half (schema v9)
**Description:** Optional `covers TEXT[]` on `obligation_candidates` and `obligation_details`, the candidate immutability trigger
re-created to include it, the candidates route accepting it, and `publish.mjs` copying it.
**Acceptance:** [x] a candidate without `covers` is accepted exactly as today; [x] names must exist in the stored Change Analyst output (an invented one is dropped and counted: `coversDropped`); [x] earlier checksums unchanged (no earlier schema file differs); [x] immutability tests still pass (and a saved candidate's list is now fixed too).
**Verify:** BT `evaluation-postgres.test.mjs`; BT `agents-store-http.test.mjs`; BT `evaluation-agents-http.test.mjs`; **all**.
**Dependencies:** S2. **Files:** `schema-v9.sql` (new), `migration.mjs`, `agents-store.mjs`, `publish.mjs`, tests. **Size:** M.

### [x] Q4: Writer "changes it addresses", agents half
**Description:** The Writer is shown the Change Analyst's changed items with labels `X1…`, may answer `changes: ["X1","X3"]` per
candidate, and `s_writer` verifies each label against the stored output (as it already verifies fact labels).
**Acceptance:** [x] one optional paragraph, added only when the Change Analyst named items (the base Writer prompt's digest is pinned and unchanged); [x] unknown labels dropped and counted (`unknownChanges`); [x] a candidate without the field behaves as today; [x] all existing runner tests pass unchanged (agents suite 198 passed, 193 before).
**Verify:** PT `test_runner.py`; PT `test_runner_rules.py`; whole agents suite.
**Dependencies:** Q3. **Files:** `outputs.py`, `prompts.py`, `runner.py`, `test_runner.py`. **Size:** M.

### [x] Q5: Change coverage (QM7)
**Description:** Compute "changed items named by an obligation" against the Change Analyst's stored list; list the unnamed ones.
**Acceptance:** [x] worded "named by an obligation", never "verified" or "tested"; [x] evaluations before Q3 show "not recorded" (and so does any run whose Writer was not asked, or whose records disagree); [x] zero denominators show "—" (a recorded figure always has at least one item, so a zero denominator is shown as not recorded).
**Verify:** backend unit `quality.test.mjs`; BT `evaluation-review-http.test.mjs`.
**Dependencies:** Q2, Q4. **Files:** `quality.mjs`, `quality-load.mjs`, the two tests. **Size:** S.

### [x] Q6: The card is frozen into the set
**Description:** At freeze the card (rule version and time) and each obligation's strength are stored in the v2 body inside the digest.
A frozen read shows the snapshot, never a recomputation.
**Acceptance:** [ ] digest verifies, a tampered snapshot fails; [ ] sets frozen before the card existed still read ("recorded before the card existed"); [ ] freeze rules unchanged.
**Verify:** BT `evaluation-freeze-http.test.mjs`; **all**.
**Dependencies:** Q2, S13. **Files:** `freeze.mjs`, `evaluation-freeze-http.test.mjs`, spec `DATA-MODEL.md`. **Size:** S.

### [x] Q7: The Obligation quality card (UI)
**Description:** A collapsible card between the summary and the freeze panel: one-line summary for everyone, the measures as a
definition list with the lists behind them, the standing note "Measured against what the agents found. It does not show that nothing was missed."
**Acceptance:** [ ] no score, no verdict colour; [ ] "—" with a reason for zero denominators; [ ] four speculation states; [ ] `aria-expanded` button, headings, lists; [ ] model strings rendered as text.
**Verify:** FT `quality`; FT `review-ui`; **types**.
**Dependencies:** Q2. **Files:** `QualityCard.tsx` (new), `ReviewPage.tsx`, `review-model.ts`, `theme.css`, `quality-card.test.tsx` (new). **Size:** M.

### [x] Q8: Strength badges and "Before you freeze"
**Description:** `StrengthBadge` in the rail and detail ("Evidence: strong / weak / none", "Speculated · no evidence"), the plain
explanation of the badge, "Model's own estimate (not evidence)" for confidence, and the advisory "Before you freeze" line.
**Acceptance:** [ ] text, not colour alone; [ ] the freeze button and its rules are unchanged; [ ] the advisory names undecided obligations, uncovered requirements and kept-but-untriaged ideas.
**Verify:** FT `review-ui`; FT `quality`; **types**.
**Dependencies:** Q7. **Files:** `StrengthBadge.tsx` (new), `ReviewSummary.tsx`, `ObligationDetail.tsx`, `ReviewPage.tsx`, tests. **Size:** M.

### [x] Q9: The snapshot on the frozen page and export
**Description:** "As it stood when frozen" with the card and per-obligation strength; the JSON export carries it.
**Acceptance:** [ ] missing snapshot message; [ ] digest check unchanged; [ ] accessible.
**Verify:** FT `frozen`; **types**.
**Dependencies:** Q6, Q7. **Files:** `FrozenSetPage.tsx`, a test, `theme.css`. **Size:** S.

### [x] Q10: Native path, documentation and the recorded decision
**Description:** Extend `review-browser.py`: open the card, see the strength badges, freeze, read the snapshot. Update
`docs/obligation-workflow.md`, `DESIGN.md`, `DATA-MODEL.md`, and record the rule and the card as a decision in `docs/blueprint/PLAN.md`.
**Acceptance:** [ ] native review passes (or its stale step is named); [ ] docs state what the card does not claim (completeness, truth, a Critic score).
**Verify:** native review; **all**; **bundle** in its own commit.
**Dependencies:** Q9. **Files:** `review-browser.py`, `docs/obligation-workflow.md`, `DESIGN.md`, `docs/blueprint/PLAN.md`. **Size:** S.

**Phase 3 built (2026-12-15), without Q3 to Q5:**
- `quality.mjs` (pure; 11 tests), `quality-load.mjs` (three queries beside what the review already read, shared `speculationState`), the review payload (`quality`, `strength`),
  the freeze snapshot (`quality`, `strength` in the v2 body, inside the digest), `QualityCard.tsx`, `StrengthBadge.tsx`, the "Before you freeze" line, the frozen-page
  snapshot, 8+2 frontend tests, 3 backend tests, the native path (15 checks, passes), docs and **P-39**.
- **Interpretation:** "Before you freeze" lists uncovered requirements, open conflicts and questions; undecided obligations cannot exist when the freeze panel shows, and kept
  ideas already have their own line (Checkpoint 3's note). The "Model's own estimate (not evidence)" line for confidence (Q8) is not built: the review payload carries no confidence.
- **Built afterwards (2026-12-15, same day):** Q3 (schema v9, store, publish), Q4 (the Writer's X-labels and `changes`, label check, `changeItemsShown`), Q5 (change coverage, "not recorded"
  unless the Writer was asked) and the Q8 confidence line (`modelConfidence`, shown in the detail, never counted). Interpretation: "dropped and noted" for an invented name is
  "dropped and counted" (`coversDropped` in the save's answer, `unknownChanges` in the Writer's step output), because a new validation-flag kind would change a released CHECK list.
- **Not measured yet:** the older browser suites (see the report).

### [ ] Final checkpoint: all three modules
- [ ] Final gate from the plan: **all**, the PostgreSQL suites, the whole agents suite, native browser suites with baseline numbers, bundle, docs, PLAN decisions.
- [ ] Spec success criteria checked one by one: notifications 1 to 7 (including 1a), speculation 1 to 9, quality 1 to 9.
- [ ] Refresh the knowledge graph if `graphify-out/` exists. Report what was not claimed: hosted acceptance, live AI quality, independent QE.
- [ ] Review with the owner. Push only if asked.

### [x] Change 2026-12-15: Send all for review, and the hint when no Policy Authority holds the application
- [x] Review payload `reviewers.policyAuthorities` (same query as the notices, signed-in person left out), test first; key-set assertion updated.
- [x] `submitAllMessage` (one notice per batch, counts only, within 500 characters), unit tests.
- [x] `POST /api/evaluations/:id/submit-for-review`: lock order change, evaluation, obligations (as freezing); `expected` must match the drafts exactly; each draft through the ordinary submit; all or nothing with the draft's own code and its title named; per-obligation events plus `OBLIGATIONS_SUBMITTED`; one notice per Policy Authority. 8 HTTP tests including two simultaneous sends and a cross-tenant refusal.
- [x] Page: "Send for review" panel and the hint; one request at a time, never repeated by itself, focus on the status message afterwards, answers after leaving the page change nothing. 13 component tests, 1 model test.
- [x] Native review suite: the last draft goes through the panel (16 checks pass); the hint is **not** shown natively (the fixture always has an authority), only in component and HTTP tests.
- [ ] Full backend `npm run check` after these changes (see the report in the conversation).
