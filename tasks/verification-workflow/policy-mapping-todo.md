# policy-mapping: task list

Plan: [policy-mapping-plan.md](policy-mapping-plan.md). Spec:
[SPEC-policy-mapping.md](../../spec/verification-workflow/SPEC-policy-mapping.md).

Status: **`policy-mapping` is built: tasks 1–11 done (2026-12-25). Checkpoint D is outstanding.**

Every task:
1. Write the failing test first.
2. Implement.
3. Run the focused tests, then `npm run check`.
4. Commit locally on `feat/verification-workflow`.

Never stage `docs/obligation-workflow.md`. Never touch myDiya.

## Phase 1: Foundation

### Task 1: Schema 11

**Description:** Add evaluation add-on version 11 with these tables, for the round, its pinned policy list, proposals,
decisions, items and suggestions:
- `policy_mapping_rounds`
- `policy_mapping_policies`
- `policy_mapping_proposals`
- `policy_mapping_decisions`
- `policy_mapping_items`
- `suggested_policies`

Triggers:
- A round's status moves only forward: `RUNNING` → `AWAITING_AUTHOR` → `PASSED`/`STOPPED`, or `RUNNING` → `FAILED`.
- Its commit is written once.
- All other rows are insert-only.

Also add the notice kinds `VERIFICATION_LINKS_READY` and `VERIFICATION_STOPPED`, and grant the web login insert and read
only, as for frozen sets. (Built 2026-12-24: the web login also updates a round's progress columns only, as for
evaluations, because the internal save and the submit run as that login under P-32. The spec's Data section says so.)

**Acceptance criteria:**
- [x] A fresh database migrates to 11. A database at 10 migrates to 11, with the checksums of versions 1 to 10
      unchanged.
- [x] The database refuses any update or delete of proposals, decisions, items, suggestions and pinned policies, and any
      backward or skipped status change of a round.
- [x] A request key is unique per frozen set, and at most one round per set is `RUNNING` or `AWAITING_AUTHOR`.

**Verification:** `npm --prefix backend test` (the new schema test), then `npm run check`.

**Dependencies:** None.

**Files likely touched:**
- `backend/server/evaluation/schema-v11.sql`
- `backend/server/evaluation/migration.mjs`
- `backend/server/evaluation/permissions.sql`
- `backend/server/evaluation/agents-permissions.sql` (revoke for the RAG reader)
- `backend/test/policy-mapping-schema.test.mjs`

**Estimated scope:** M

### Task 2: The pure checks (Python)

**Description:** Pure functions, with no model, database or network:
- Label the pinned policy obligations `P1…Pn` from `read_policies` output.
- Check the Policy Analyst's answer:
  - throw away unknown labels, inexact quotes and any `SUGGESTED-` id;
  - allow at most 5 links per obligation, and exactly the allowed keys;
  - require each obligation to have either links or a suggestion.
- Build the suggested policy's copy-ready YAML in the repository's own format.
- Batch the obligations, at most 30 per batch.

**Acceptance criteria:**
- [x] With the VendorPay fixture, "Prevent requester self-approval" → `P<n>` = FIN-001.1 is kept, and a wrong label or an
      inexact quote is thrown away, with its reason.
- [x] An answer that names a `SUGGESTED-` id as a link, or leaves an obligation with neither links nor a suggestion,
      never produces a link.
- [x] A pinned list with more than 500 policy obligations is refused with `POLICIES_TOO_LARGE`. It is never cut down.

**Verification:** `npm --prefix backend run test:agents` (the new pytest file).

**Dependencies:** None.

**Files likely touched:**
- `agents/qivvera_agents/policy_mapping.py`
- `agents/qivvera_agents/outputs.py` (the answer's schema)
- `agents/tests/test_policy_mapping.py`

**Estimated scope:** S

## Checkpoint A
- [ ] PostgreSQL and agents tests pass; `npm run check` passes.

## Phase 2: Start verification, through to proposals

### Task 3: Start verification and read it

**Description:** `POST /api/frozen-sets/:setId/verification` takes `{ requestKey, digest, aiConfirmed }`:
- Author on the application only.
- Refused if the digest does not match, or if the stored body does not verify.
- At most once per request key.
- Round 1 uses the frozen set's `indexVersions.POLICY_GRAPH` commit. With none recorded, it fails with
  `POLICY_COMMIT_UNKNOWN`.
- `aiConfirmed` is the round's tick box (the user's decision 1a, 2026-12-24): with it, an AGENTS consent is recorded and
  linked to the round, and the model's key is sent; without it, no consent, no model and no key.

It asks the agents service to run the round (202). If the agents service cannot be reached, the round is FAILED with a
reason.

`GET /api/frozen-sets/:setId/verification` returns every round with its contents. Any role on the application can read
it.

**Acceptance criteria:**
- [x] An Author starts round 1 once. The same key returns the same round; another key while one is open gives 409
      `ROUND_OPEN`.
- [x] A Policy Authority, a Viewer or a person from another tenant cannot start. The person from another tenant gets 404
      on both routes and learns nothing.
- [x] The tenant and the person come only from the session. A body field naming another set, application or tenant is
      refused or ignored, and the test proves it.

**Verification:** the new HTTP test (`backend/test/policy-mapping-http.test.mjs`), then `npm run check`.

**Dependencies:** Task 1.

**Files likely touched:**
- `backend/server/evaluation/policy-mapping.mjs`
- `backend/server/evaluation/service.mjs`
- `backend/server/evaluation/agents-client.mjs`
- `backend/api/endpoints/verification/start-verification.ts`, `get-verification.ts`
- `backend/api/routes.ts`
- `backend/test/policy-mapping-http.test.mjs`

**Estimated scope:** M

### Task 4: Internal routes: save and fail

**Description:** The agents service posts a round's results.
- **Save:** the pinned list, the checked proposals and the suggestions. Node checks again:
  - every proposal names a row of the pinned list;
  - every obligation is an accepted one of this set;
  - no `SUGGESTED-` id is used as a link.

  Then the round moves to AWAITING_AUTHOR (writing the commit for a Check-again round), and the starter gets the
  `VERIFICATION_LINKS_READY` notice in the same transaction.
- **Fail:** the round moves to FAILED with a code and a message, and its starter gets the `VERIFICATION_FAILED` notice
  (the user's decision 3a, 2026-12-24). `POLICY_FILES_UNREADABLE` carries the files, and Node writes the sentence (2a).
- **Timeout** (the user's decision 4a, 2026-12-24): a round RUNNING for more than 60 minutes is shown as timed out; a late
  save or fail ends it FAILED with `ROUND_TIMED_OUT`, tells its starter, and is refused. Check again (Task 7) records it too.

**Acceptance criteria:**
- [x] A save that breaks any of these checks is refused whole, and nothing is stored.
- [x] Save and fail work once per round. A second call, or a call for a round that is not RUNNING, is refused.
- [x] Only the agents service's credential is accepted. A user session gets 401 or 403.
- [x] A failed or timed-out round tells its starter; the notices open the frozen set's page.

**Verification:** the HTTP test, then `npm run check`.

**Dependencies:** Task 3.

**Files likely touched:**
- `backend/server/evaluation/policy-mapping.mjs`
- `backend/server/evaluation/notification-text.mjs`
- `backend/api/endpoints/internal/policy-mapping-save.ts`, `policy-mapping-fail.ts`
- `backend/api/routes.ts`
- `backend/test/policy-mapping-http.test.mjs`

**Estimated scope:** M

### Task 5: The agents-service job

**Description:** `POST /v1/policy-mapping-rounds/{roundId}/run` (202, service credential only). It:
1. Reads the policies repository at the pinned commit (or resolves the head for a Check-again round) with
   `GitHubReader` and `read_policies`.
2. Labels the list and asks the Policy Analyst's new no-tools job for each batch.
3. Runs the task 2 checks.
4. Posts save, or fail with a code.

The GitHub token and the LLM key stay in request scope: never logged, saved or written to `os.environ`. With no AI
configured, it saves the pinned list with no proposals, and says why.

**The save and fail contract, as Node checks it (settled in Task 4, 2026-12-24):**
- Send the pinned rows without `appliesTo` (Node refuses unknown fields; the table has no such column).
- Remove repeats from a suggestion reason's `factIds` (a model can cite `F1` twice; Node refuses a repeated id).
- With `model: null` (no AI confirmed), send no proposals and no suggestions, and a `note` saying why.
- Always send the `commit` read; for a Check-again round it is the resolved head, written once by the save.
- A reader refusal (`read_policies` `refused`) fails with `POLICY_FILES_UNREADABLE` and `files: [{ file, reason }]`.
  Other failures send `{ code, message }`. Never `POLICY_COMMIT_UNKNOWN`, `AGENTS_UNAVAILABLE` or `ROUND_TIMED_OUT`.

**Acceptance criteria:**
- [x] With a fake GitHub transport and a scripted model, a VendorPay round saves the expected proposals and suggestions.
- [x] An unreadable repository, a model error or an invalid answer ends in fail with a code. It never retries
      automatically.
- [x] A log and saved-rows check finds neither the token nor the key.

**Verification:** `npm --prefix backend run test:agents`.

**Dependencies:** Tasks 2 and 4.

**Files likely touched:**
- `agents/qivvera_agents/policy_mapping.py`
- `agents/qivvera_agents/prompts.py`
- `agents/qivvera_agents/mapping_api.py` (the router)
- `agents/qivvera_agents/app.py`
- `agents/tests/test_policy_mapping.py`

**Estimated scope:** M

## Checkpoint B
- [ ] Start → proposals saved works end to end with a scripted model.
- [ ] Every new user route has a passing cross-tenant negative test.
- [ ] Review with the user.

## Phase 3: The Author decides

### Task 6: Submit a round

**Description:** `POST /api/policy-mapping-rounds/:roundId/submit` takes
`{ requestKey, proposalsDigest, decisions, added: [{ obligationId, policyLabel }] }`:
- Author only, all or nothing.
- 409 `ROUND_CHANGED` if the proposals differ from what the page showed.
- Each added link must be a row of the round's pinned list; it is stored as proposed and confirmed by the Author.

It writes the decisions and one item per accepted obligation (LINKED or NO_POLICY). The round becomes PASSED, or
STOPPED with the `VERIFICATION_STOPPED` notice to every Author and Policy Authority, in the same transaction.

**Acceptance criteria:**
- [x] The VP-184-like fixture gives STOPPED: one NO_POLICY with its suggestion, and one notice per Author and Policy
      Authority.
- [x] Confirming every link, or adding the missing one by hand, gives PASSED.
- [x] A link that is not in the pinned list, a stale digest or a second submit is refused, and nothing is stored.
- [x] Cross-tenant negative test.

**Verification:** the HTTP test, then `npm run check`.

**Dependencies:** Task 4.

**Files likely touched:**
- `backend/server/evaluation/policy-mapping.mjs`
- `backend/api/endpoints/verification/submit-policy-mapping-round.ts`
- `backend/api/routes.ts`
- `backend/server/evaluation/notification-text.mjs`
- `backend/test/policy-mapping-submit-http.test.mjs`

**Estimated scope:** M

### Task 7: Check again

**Description:** `POST /api/frozen-sets/:setId/verification/check-again` takes `{ requestKey, aiConfirmed }`:
- Author only.
- Only after a round ended STOPPED or FAILED.

It creates the next round with `policies_ref = HEAD` and asks the agents service to run it. When the proposals are
saved, a proposal is marked "unchanged since round N" when it has the same policy obligation id and statement as a link
confirmed in round N. A confirmed link that is not proposed again is brought back the same way (the user's decision,
2026-12-25).

**Acceptance criteria:**
- [x] Check again after STOPPED makes round 2. Round 1 and everything in it are unchanged.
- [x] Check again while a round is open gives 409 `ROUND_OPEN`; after PASSED it is refused.
- [x] Unchanged links are marked, and still need the Author's confirmation.
- [x] Cross-tenant negative test.

**Verification:** the HTTP test, then `npm run check`.

**Dependencies:** Task 6.

**Files likely touched:**
- `backend/server/evaluation/policy-mapping.mjs`
- `backend/api/endpoints/verification/check-again-verification.ts`
- `backend/api/routes.ts`
- `backend/test/policy-mapping-http.test.mjs`

**Estimated scope:** S

## Checkpoint C
- [x] Through the API, with a scripted agents service: start → submit → STOPPED → Check again → submit → PASSED.

## Phase 4: Screens and proof

### Task 8: Verification section, part 1

**Description:** A Verification section on the frozen set page, with these states:
- not started, with Start verification for Authors only;
- running, asking again every few seconds;
- failed, with the reason and the action that can follow.

Results are bound to the visit, set and round, so an old response never changes a newer page.

**Acceptance criteria:**
- [x] An Author sees Start verification; a Policy Authority and a Viewer do not.
- [x] Running and failed show what the spec says.
- [x] A response for an earlier round or visit changes nothing (Vitest).

**Verification:** `npm --prefix frontend test`, then `npm run check`.

**Dependencies:** Task 3.

**Files likely touched:**
- `frontend/src/registration/VerificationSection.tsx`
- `frontend/src/registration/FrozenSetPage.tsx`
- `frontend/src/registration/registration-module.tsx` (API calls)
- `frontend/src/registration/verification-section.test.tsx`

**Estimated scope:** M

### Task 9: Verification section, part 2

**Description:**
- **Awaiting:** per obligation, the proposed links with the policy's exact words and the AI's reason; Confirm and
  Remove; Confirm all unchanged; + Add policy (a searchable list of the pinned rows); Submit.
- **Stopped:** "Indeterminate: no policy", the suggestion, Copy text, Check again.
- **Passed:** what the spec says.
- **Rounds:** a read-only list of earlier rounds.

**Acceptance criteria:**
- [x] Every control is reachable and named for screen readers, and works with the keyboard.
- [x] Submit sends exactly what the page showed; `ROUND_CHANGED` shows a reload message.
- [x] Copy text copies the suggested YAML unchanged.

**Verification:** `npm --prefix frontend test`; check with the 21st `check` tool (read-only); then `npm run check`.

**Dependencies:** Tasks 6, 7 and 8.

**Files likely touched:**
- `frontend/src/registration/VerificationSection.tsx`
- `frontend/src/registration/verification-section.test.tsx`
- CSS in `frontend/static` if needed

**Estimated scope:** M

### Task 10: Native browser suite

**Description:** A new native suite with its own fixture and a scripted agents service. It runs: start → confirm →
STOPPED → Check again → add a link by hand → PASSED. It is added to the suite list.

**Acceptance criteria:**
- [x] The new suite passes in a real browser. Blocked or unavailable fails; there is no stubbed rendering.
- [x] The report lists which older suites still fail, and why that is not this module.

**Report (2026-12-25, `npm --prefix backend run test:browser`):** `verification-browser.py` and `review-browser.py`
pass. Ten older suites fail, the same ten as measured on a clean baseline on 2026-12-17, on steps from before the
redesign: `browser-workflow` looks for "+ Register application"; `browser-resolution`, `first-release`, `drafting`,
`impact`, `templates`, `navigation`, `pr-assurance` and `registration` look for a "Sign out" button that is now inside
the account menu; `browser-assurance` waits for a "NOT READY" heading. None of them reaches the frozen set page,
which is the only page this module's styles apply to. The native browser gate is therefore not green.

**Verification:**
`PATH=<node22>:<.venv-browser>/bin:$PATH npm --prefix backend run test:browser` (or the new suite alone).

**Dependencies:** Task 9.

**Files likely touched:**
- `backend/test/verification-browser.py`
- `backend/test/verification-browser-fixture.mjs`
- `backend/test/run-browser-suites.py`

**Estimated scope:** M

### Task 11: Documentation and graphify

**Description:** Add `docs/verification-workflow.md`, written for the user and the deployer:
- what policy mapping does and who does what;
- the API;
- schema 11, and the note that schema 11 is deployed together with this build.

Then:
- mark the module built in the capability map and in this list;
- refresh graphify with `--update`.

**Acceptance criteria:**
- [x] The doc matches the built behaviour. Every route and error code in it exists.
- [x] The map's status line says `policy-mapping` is built.

**Verification:** read through by the user (**pending**); `npm run check`.

**Graphify (2026-12-25):** code re-read with `graphify update`. The changed documents were not re-read for meaning.

**Dependencies:** Task 10.

**Files likely touched:**
- `docs/verification-workflow.md`
- `spec/verification-workflow/capability-map.md`
- this file

**Estimated scope:** S

## Checkpoint D: complete
- [ ] Every success criterion in the spec is met.
- [ ] `npm run check`, `test:agents` and the new browser suite pass.
      (2026-12-27: criteria 1–7 are backed by passing tests. `test:agents` 352 passed; browser suite 8 of 8; frontend 627 of 627; backend 1234 of 1240. The 6 backup and restore tests fail here because `pg_dump` is not installed, so this stays open until they run.)
- [x] A run by hand on VP-184 with a real model. It needs a frozen set in the local database, so ask the user before
      deciding and freezing obligations there.
- [x] Review with the user. (2026-12-27: asked for a clearer screen, which was redesigned and accepted.)
