# Implementation Plan: Addendum V2.1 (review notifications, speculated obligations, obligation quality)

Source specs (all approved 2026-12-15 with the recommended answer to every open question):
- [SPEC-review-notifications.md](../../spec/obligation-workflow/SPEC-review-notifications.md)
- [SPEC-speculated-obligations.md](../../spec/obligation-workflow/SPEC-speculated-obligations.md)
- [SPEC-obligation-quality.md](../../spec/obligation-workflow/SPEC-obligation-quality.md)
- Map and build order: [capability-map.md](../../spec/obligation-workflow/capability-map.md), addendum V2.1

Task list: [addendum-v2-1-todo.md](addendum-v2-1-todo.md). Branch: `feat/obligation-workflow`.
Status: **proposed, waiting for the owner's review. No code until approved.**

> **Change, 2026-12-15 (owner instruction, after the build):** one deep Critic agent now raises and checks the speculated ideas; the separate no-tools
> Speculator step was removed. This plan is kept as written for the record; see the note at the top of [addendum-v2-1-todo.md](addendum-v2-1-todo.md).
File names: the earlier plan of this initiative is `plan.md` / `todo.md` in this folder (all done); the root `tasks/plan.md`
is the older PR-assurance demo plan with open tasks. Neither is touched.

## Overview

Three additive modules, built in this order, each ending at a checkpoint where everything still works:

1. **review-notifications** (4 tasks). The proposing Author is told about every accept or reject, and the Policy Authorities are
   told when an Author withdraws an obligation (owner decision 2026-12-15), each written in the action's own transaction. The
   header bell shows an unread count. Foundation for the next module's wording.
2. **speculated-obligations** (14 tasks). A Speculator proposes evidence-less ideas, a Critic agent keeps or drops each with a
   reason, the Author submits or dismisses the kept ones, and a submitted one goes through the existing review and freeze,
   marked speculative.
3. **obligation-quality** (10 tasks). A code-computed quality card, a strength badge per obligation, the Writer naming the
   changed items it addresses (checked by code), and a snapshot of the card inside the frozen set.

The evidence-backed flow is untouched in all three. With the speculation switch off, today's behaviour and tests stand.

## What I found in the code (so the plan fits it)

| Fact | Where | Consequence |
|---|---|---|
| The decision is saved by `transitionObligation`, which opens its **own** transaction; the event and notifications are written afterwards in a second one | `workflow-repository.mjs` line 144, `review.mjs` `act` | N2 adds an optional `within` (the repository already does this in four methods); S1 makes the transition usable inside another transaction |
| `notifications.kind` is an unnamed inline CHECK | `schema-v6.sql` | N1 finds the constraint by catalogue lookup, not by guessed name |
| `step_key` accepts `^[a-z]+(\.[a-z_]+)*$` | `schema-v3.sql` | `agent.speculator` and `agent.speculation_critic` need **no** schema change |
| `obligation_details.origin` is an inline CHECK (`GENERATED`, `MANUAL`) plus a sibling rule `(origin='GENERATED') = (candidate_id IS NOT NULL)` | `schema-v5.sql` | S2 widens the CHECK; `SPECULATED` with a null candidate already satisfies the sibling rule |
| Agents have **no** database login; everything goes through `/internal/evaluations/:id/...` routes | P-32, `agents-store.mjs` | S3 adds one internal route; `agents-permissions.sql` must revoke the new table |
| The Critic (`validate`) step is fatal, and a step that fails 3 times fails the evaluation | `runner.py` `step`, `run` | S8 must catch the failure of the two new steps and carry on to publish |
| The served frontend bundle `frontend/public/app.js` is committed | commit `45ef855` | each frontend phase ends with a bundle rebuild commit |
| A native review suite already exists and covers submit → accept → freeze for two roles | `backend/test/review-browser.py` | extend it instead of writing a new one; measure its baseline first because five other suites are stale |
| 6 backend tests fail on this machine only because `pg_dump` and the PostgreSQL client tools are missing | earlier `npm run check` | baseline for every checkpoint: expect exactly those 6 |

## Architecture decisions (from the approved specs, repeated so the plan stands alone)

- Model text is **never** stored as a fact, citation or `obligation_facts` row. Evidence strength is computed by code only.
- Schema files are numbered in build order and never edited once released: **v7** notifications (N1), **v8** speculation (S2),
  **v9** `covers` columns (Q3). Each is additive; the ledger checksum protects it. The workspace schema is not touched.
- Only an Author's submit creates a `SPECULATED` obligation. Policy Authorities see only submitted items.
- Notifications follow the approved two-way matrix: Author to Policy Authority on submit, re-submit and withdraw; Policy Authority to
  the proposing Author on question, accept, reject and freeze; speculation-ready to the requester.
- The two new agent steps are non-fatal and fail closed: a failure means nothing reaches the Author, the evaluation still publishes.
- The frozen set `kind` becomes `qivvera.frozen-obligation-set/v2` for sets that carry origin, speculation and the quality card.
  Old v1 sets stay readable and their digests still verify.
- No new gate: the card and the untriaged-speculation notice are advice. Freeze rules stay as today.
- Commit after each task, locally, on `feat/obligation-workflow`, as in earlier phases. **Nothing is pushed unless you ask.**

## Dependency graph

```
N1 schema v7 ─► N2 decision + withdrawal notices ─► N3 bell + labels ─► N4 native + docs ─► [Checkpoint 1]
                    │ (submitMessage)
S1 submit-in-tx ──┐ │
S2 schema v8 ─────┼─► S3 save route ─► S4 review read ─► S5 dismiss ─► S6 submit ─► [Checkpoint 2: backend]
                    │
S7 agent shapes ─► S8 agent steps ─► S9 pipeline picture ──────────────────────────► [Checkpoint 3: agents]
S4,S6 ─► S10 section ─► S11 actions ─► S12 submitted item ─► S13 freeze v2 ─► S14 native + docs ─► [Checkpoint 4]
S4 ─► Q1 pure rule ─► Q2 payload ─► Q5 change coverage ─► Q6 freeze snapshot ─► Q7 card ─► Q8 badges ─► Q9 frozen page ─► Q10
Q3 backend `covers` ─► Q4 agent `changes` ─► Q5
```

S1 and S7 have no dependency on earlier tasks. S1 is done first in phase 2 because it is the riskiest unknown.
S7 (pure Python) can run any time after N-phase; the plan keeps one order for a single person.

## Phases

### Phase 1: review-notifications (N1 to N4), then Checkpoint 1
### Phase 2: speculated-obligations (S1 to S14), with Checkpoints 2, 3 and 4
### Phase 3: obligation-quality (Q1 to Q10), then the final checkpoint

Task details, acceptance criteria and verification are in the todo file.

## Parallelism

One person, one order: nothing here is worth running in parallel. If two people helped: the agents tasks (S7, S8, Q4) and the
frontend tasks (N3, S10 to S12, Q7 to Q9) only meet the backend through the payload shapes, which are fixed in the specs.
Anything touching `review.mjs`, `workflow-repository.mjs`, `freeze.mjs` or a schema file must stay sequential.

## Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| The submit must create, submit and mark in **one** transaction, but `transitionObligation` opens its own | High | S1 first: extract an in-transaction core with no behaviour change; the existing workflow and legacy-route tests are the safety net |
| `transitionObligation` is shared with legacy obligation routes | High | N2 and S1 add only optional parameters; run the whole backend suite after each; no change to the signature's defaults |
| A failed Speculator or Critic could fail a whole evaluation | High | S8 catches the step failure; tests: failed Speculator, failed Critic, invalid JSON three times, switch off, all still publish |
| Prompts cannot be proven good by fake-model tests | Medium | Code checks (one verdict per idea, caps, duplicates, labels) are tested; **live AI quality and the real Critic's judgement are a separate gate** (`AGENTS.md`); no task claims them |
| Writer prompt change (Q4) could alter existing candidate output | Medium | the field is optional, one prompt sentence, unknown labels dropped by code; the existing runner tests must pass unchanged |
| Frozen body v2 is defined across S13 and Q6 | Medium | the branch is unreleased and no v2 set exists outside tests; do not freeze or deploy between S13 and Q6 |
| The policy lens may query both graphs, making `GRAPH_RESULT` ambiguous for the strength rule | Medium | Q1 begins by reading what that lens can query and records the answer; rule version stays `strength/v1`; the cleaner fix (store the graph on the evidence row) stays deferred |
| Native suites are partly stale | Medium | N4 measures the review suite today before changing it; I report the number, never "green" by assumption |
| Review page grows too large | Low | new parts are separate components (`SpeculationSection`, `QualityCard`, `StrengthBadge`); `ReviewPage` only mounts them |
| 12 decisions give 12 notices | Low | accepted for V1 (spec Q3); revisit after real use |
| Local PostgreSQL tests need Docker | Low | use only Qivvera's `scripts/with-postgres.mjs` throwaway container; never touch myDiya containers or ports |

## Definition of done for every task

Failing test first, then the code; focused tests pass; `npm run typecheck` and the related suite pass; no existing test changed to
fit new behaviour unless the spec says the behaviour changed; docs updated where the task says so; local commit with the
Co-Authored-By line. A task that cannot meet this is stopped and reported, not worked around.

## Final gate (end of phase 3)

`npm run check` (expect only the 6 known `pg_dump` failures), `npm --prefix backend run test:postgres`, the agents tests
(`agents/.venv/bin/python -m pytest agents/tests`), the native browser suites with the baseline numbers stated, a rebuilt bundle,
`docs/obligation-workflow.md` and `DESIGN.md` updated, `PLAN.md` decisions recorded. Not claimed: hosted acceptance, live AI
quality, independent QE (separate gates in `AGENTS.md`).

## Rules of the plan (not questions)

- Commit after each verified task, locally; push only when you ask (your standing rule).
- `docs/blueprint/PLAN.md` decisions take the next free P-numbers; tell me if the architect wants specific ones.

## One correction to an approved spec (approved by the owner 2026-12-15; specs and tasks updated)

**When the "speculation ready" notice is sent.** The speculation spec says it is written when the agents save the kept ideas, while the
evaluation is still `ANALYSING`. If publishing then failed, the evaluation would end `FAILED` after the Author was told ideas are
"waiting for your decision", with nothing they can act on (the review page is read-only until publish). Proposed: send it from the
**publish** step, in the same transaction as the existing "drafts are ready" notice, and only when at least one idea is `PROPOSED`.
If you agree I will change the speculation spec (data-flow step 3, the notifications table, S3 and the publish task) before
building. If not, the spec stays as approved.

## Change note, 2026-12-15: "Send all for review" and the no-authority hint (stakeholder request)

Asked by the stakeholder, built as an addition to the review-notifications module (no new module, no schema change, no new agent):
- A button on the review page that sends **every draft** (the agents', the hand-made, a taken-back speculated one) to the Policy
  Authorities assigned to the application, in one all-or-nothing request, bound to the drafts the page showed.
- A hint for Authors when nobody else holds the Policy Authority role on the application.

Decisions taken while building (flag to the owner if any is wrong): kept speculated ideas are **not** sent by it (an idea is not an obligation
until an Author submits it with a note; the speculation spec says ideas never reach the authority automatically); an obligation sent back with a
question is **not** sent by it (it would claim a question was answered); the Policy Authorities get **one notice per batch**, not one per
obligation; sending with no Policy Authority is still allowed (as a single submit is), and the page warns instead. Wording and edge cases are in
`SPEC-review-notifications.md` ("Wording for send all").

**Owner decision, 2026-12-15 (MVP):** keep one notice per batch. Left for the stakeholder: whether kept speculated ideas should also be sent by it.
