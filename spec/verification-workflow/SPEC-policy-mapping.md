# Spec: Policy mapping (module `policy-mapping`) — V1

Status: **approved by the user 2026-12-24** (open questions answered: 24a, 25a, 26a). **Built 2026-12-25**, not merged or deployed.
Outstanding: a run by hand with a real model, and the user's review ([task list](../../tasks/verification-workflow/policy-mapping-todo.md), Checkpoint D).
Module of [capability-map.md](capability-map.md). Depends on `frozen-set` (built). The next module, `test-coverage`, starts
only from a policy check that passed.

## Where this spec differs from the map (agreed by the user 2026-12-24)

1. **Who confirms a link, and where.** D6 said the reviewer corrects the link on the review page before the freeze. Here
   the **Author** confirms every link **after** the freeze, on the frozen set's page, when verification starts.
   - AGENTS.md (Increment 7) says model text cannot supply mappings, so a link counts only once a person confirms it.
   - The first check and "Check again" then work the same way, in one place.
   - How sets are frozen does not change.

   **Agreed by the user, 2026-12-24 (25a).**
2. **"Set aside in a new version and freeze again" (D20, way 2) is not possible today.** After a freeze, no new version
   can be started for that commit (`docs/obligation-versions.md`). **Decided by the user, 2026-12-24:** for the MVP the
   ways out after a freeze are Check again (once the policy owner adds the policy) or a new PR commit; lifting the rule
   is a later change.
3. **The stored state is `NO_POLICY`, not `INDETERMINATE`.** The screen says "Indeterminate: no policy". In the data,
   INDETERMINATE already means a result of the profile rules (D13): "NOT_ASSESSED on a critical policy". Keeping the two
   apart stops one being mistaken for the other.

## Assumptions

1. Only **ACCEPTED** obligations are mapped. REJECTED ones are not part of verification.
2. One obligation can map to several policy obligations. For example, "Never expose full account numbers in API
   responses or logs" maps to SEC-001.2 and SEC-001.3.
3. The first check uses the policies commit that the frozen set recorded (`indexVersions.POLICY_GRAPH`). Only "Check
   again" moves to a newer commit: the head of the policies repository's default branch at that moment.
4. Qivvera never writes to the policies repository (D20).
5. VP-184 PR #7's "13 of 24 without a policy" was a rough count: an obligation was counted as covered only if a Policy
   Analyst fact pointed to it. In this module the Policy Analyst checks every accepted obligation against the whole
   policy list, so the real number may be lower. For example, "Display only the last four digits" can map to SEC-001.1.

## Objective

When a set is frozen, the Author makes sure every accepted obligation rests on a **real** policy, one written in the
company's policies repository. Only then may test coverage start. An obligation with no real policy is shown, with a
**suggested** policy, and verification stops until a real policy exists.

User stories:
- As an **Author**, I click **Start verification** on a frozen set. I see, for each accepted obligation, the policy the
  Policy Analyst proposes, and I confirm or remove each link.
- As an **Author**, when an obligation has no policy, I see why, a suggested policy and copy-ready text to send to the
  policy owner. Verification stops.
- As an **Author**, after the policy owner adds the policy to the repository, I click **Check again**, confirm the new
  links, and verification continues.
- As a **Policy Authority**, I am told when verification stops, and I can see the same page.

Example, VP-184 PR #7 (imagined as frozen):

| Accepted obligation | Policy Analyst proposes | Author | State |
|---|---|---|---|
| Prevent requester self-approval | FIN-001.1 "The person who requested a bank account change cannot approve it" | Confirms | LINKED |
| Never expose full account numbers in API responses | SEC-001.2 | Confirms | LINKED |
| Validate the IFSC format | None. Suggests `SUGGESTED-1` "Bank details must be valid before a change is saved" | — | NO_POLICY |

Result: verification **STOPPED** (1 obligation has no policy). The Author and the Policy Authorities are told.

## How it works

### Rounds

Verification of a frozen set is a series of **rounds**. Round 1 is created by Start verification; each "Check again"
creates the next round. A round is never changed after it ends, and earlier rounds stay visible.

```
Start verification (Author) ─► round 1: RUNNING
  agents service: read the policies at the pinned commit, Policy Analyst proposes links and suggestions, code checks them
  ─► AWAITING_AUTHOR: the Author confirms or removes each proposed link, and may add one by hand
  ─► the Author submits the round
        every accepted obligation LINKED ─► PASSED   (test-coverage may start; not built in this module)
        any obligation NO_POLICY        ─► STOPPED  (notice to the Author and the Policy Authorities)
STOPPED ─► Check again (Author) ─► round 2 at the policies repository's current head ─► same steps
Any step fails (GitHub, agents service, invalid answer) ─► FAILED with a reason; the Author can start a new round
```

Round states: `RUNNING` → `AWAITING_AUTHOR` → `PASSED` | `STOPPED`, or `RUNNING` → `FAILED`. No other change is
accepted (the database refuses it).

Item states, per accepted obligation in a submitted round: `LINKED` (at least one confirmed link) or `NO_POLICY`.

### Rules

- **Bound to the exact set.** Start verification sends the frozen set's id and digest. It is refused if the digest does
  not match, or if the stored body does not verify. It runs at most once per request key (as PR assurance runs do).
- **One round at a time.** A new round is refused while one is RUNNING or AWAITING_AUTHOR. Check again is allowed only
  after a round has ended STOPPED or FAILED.
- **The policies are read at one commit, in full.** The agents service reads the policies repository at the pinned
  commit through the GitHub API, using the existing pure reader (`read_policies`). It does **not** use the Neo4j policy
  graph for this: that graph keeps only one commit per application and is replaced when the repository moves on
  (`policygraph.py:137`).
- **Every link is snapshotted.** A link stores the policy id, the policy obligation id, its statement, the file, the
  file's blob SHA and the commit. Later reads never depend on the graph or the repository.
- **The AI proposes; code checks; the Author confirms.** Code throws away a proposed link if:
  - its label is not in the snapshot it was given;
  - its quote is not copied exactly from that policy obligation's statement;
  - it uses an id that starts with `SUGGESTED-`.

  The Author's confirmation is recorded with their email and time, as "confirmed by the Author". It is never shown as
  independent approval.
- **Confirmed links are brought back, never approved by themselves (decided by the user 2026-12-25).** In a new round, a
  link the Author confirmed earlier is listed again, marked "unchanged since round N", when the same policy obligation
  (policy id and obligation id) is pinned with exactly the same statement, even if the Policy Analyst did not propose it
  this time or no AI was confirmed. The Author still decides each one (one action for all unchanged links). The earlier
  round's records stay as they were.
- **Suggestions have no authority.**
  - They are stored apart from links, labelled `SUGGESTED-<n>`, and never written to the policy graph.
  - They are never given to the profile rules. A suggested severity is shown only.
  - Each comes with copy-ready YAML in the policies repository's own format (`id`, `title`, `severity`, `rule`,
    `obligations`, `appliesTo`).
- **Fail closed.** A missing policies commit, a policies repository that cannot be read, or an answer that fails the
  checks ends the round `FAILED` with a code and a sentence. No result is guessed. Round 1 with no recorded policies
  commit fails with `POLICY_COMMIT_UNKNOWN`; Check again (which reads the current head) is then offered.
- **The Author can add a link by hand** (26a). They pick any policy obligation from the round's pinned list, and code
  checks it is in that list. It is stored as proposed by the Author's email and confirmed by them.
- **No AI configured.** The round still reaches AWAITING_AUTHOR, with no proposals, a clear sentence saying why, and
  no suggestions. The Author links by hand.
- **AI is confirmed for each round (decided by the user 2026-12-24, 1a).** Start verification and Check again each carry
  `aiConfirmed`. With `true`, the Author confirms that the accepted obligations and the policy texts may be sent to the
  frozen set's model; it is recorded as an AI-processing consent (purpose `AGENTS`) with their email and time, and the
  round keeps its id. With `false`, nothing is sent to a model: the round reads the policies, reaches AWAITING_AUTHOR with
  no proposals and a sentence saying so, and the Author links by hand. The database refuses a round with a model but no
  consent.
- **A policy file that cannot be read fails the round (decided by the user 2026-12-24, 2a).** If the reader refuses any
  file (unreadable YAML, the same policy id in two files), the round ends FAILED with `POLICY_FILES_UNREADABLE`, naming
  the files. Nothing is guessed, because the policy an obligation needs may be in that file. The owner fixes the file;
  the Author then uses Check again.
- **A failed round is told to its starter (decided by the user 2026-12-24, 3a).** When a round fails after its start
  has answered (the agents service reports a failure, or the round times out on a late result), the Author who started it
  gets the `VERIFICATION_FAILED` notice with the reason, while they hold a role on the application. A failure the start
  itself answers with (`POLICY_COMMIT_UNKNOWN`, `AGENTS_UNAVAILABLE`) is shown on the page they are on, with no notice.
- **A round with no answer for 60 minutes has timed out (decided by the user 2026-12-24, 4a).** The agents service can
  crash and never report back; without a limit the set would be blocked for good. A round RUNNING for more than 60
  minutes (as an index run older than an hour counts as crashed) is shown as timed out when the set is read, and the next
  write ends it FAILED with `ROUND_TIMED_OUT`: a late save or fail from the agents service (which is then refused), or
  Check again. Settled while building: reading the set never writes, so the read shows the timeout and a write records it.
- **Tenant.** Every route takes the tenant and the person from the server-side session only. Round, job and log ids
  carry the tenant, as the evaluation jobs do today.

### Who can do what

| Action | Who |
|---|---|
| Start verification, confirm or remove links, submit a round, Check again | Author on the application |
| See rounds, links, suggestions and the copy-ready text | Author, Policy Authority, Viewer on the application |
| Get the "verification stopped" notice | Every Author and Policy Authority on the application |

## Data (evaluation add-on, schema version 11)

All tables are additive. Rows are insert-only, except a round's progress: its status moves forward only, and its commit,
model and note are written once. Triggers refuse any other update or delete. The web login may insert and read every
table, and update only a round's progress columns (`status`, `policies_commit`, `model`, `note`, `failure_code`,
`failure_message`, `submitted_by`, `submitted_at`, `finished_at`), as it does for evaluations (corrected while building,
2026-12-24: the internal save and the submit run as the web login under P-32, so "insert and read only" could not hold).

Rows are added to a round only while it is open, at their step: the pinned list, the Policy Analyst's proposals and the
suggestions while it is RUNNING; the Author's own links while it is AWAITING_AUTHOR; decisions and items when it is
submitted. So each write adds its rows first and moves the round's status last, in one transaction (added while building).

| Table | Holds |
|---|---|
| `policy_mapping_rounds` | id, frozen_set_id, frozen_set_digest, round (1, 2, …), policies_repository, policies_ref (`FROZEN_SET` for round 1, `HEAD` after), policies_commit, status, model (which model proposed the links), note (for example why nothing was proposed), failure_code, failure_message, request_key, ai_consent_id (the Author's AI confirmation for this round, or none), started_by, started_at, submitted_by, submitted_at, finished_at. model and note were added while building, 2026-12-24, so the generator is recorded and the "no AI" sentence is kept with the round; ai_consent_id with the user's decision 1a the same day |
| `policy_mapping_policies` | The round's pinned list (added while planning, 2026-12-24): round_id, label (`P1`, `P2`, …), policy_id, policy_title, policy_obligation_id, statement, file, blob_sha, commit_sha. A link the Author adds by hand must be one of these rows |
| `policy_mapping_proposals` | round_id, obligation_id, obligation_version, policy_label (a foreign key to the round's pinned row, which holds the snapshot: policy_id, policy_obligation_id, statement, file, blob_sha, commit_sha), quote, reason, proposed_by (`agent.policy_analyst` or the Author's email), unchanged_since_round. The agent's links carry a quote and a reason; one the Author adds by hand carries neither (changed while building: the snapshot is kept once, in the pinned row, and the database itself refuses a link outside the pinned list) |
| `policy_mapping_decisions` | round_id, proposal id, CONFIRM or REMOVE, decided_by, decided_at (written when the round is submitted, all together) |
| `policy_mapping_items` | round_id, obligation_id, obligation_version, state (LINKED or NO_POLICY), written when the round is submitted |
| `suggested_policies` | round_id, obligation_id, label (`SUGGESTED-<n>`), title, rule, shown_severity (`low`, `medium`, `high` or `critical`, as the policies repository writes it), reasons (a JSON list citing the obligation's frozen facts), yaml_text |

A Check-again round is created with `policies_ref = HEAD` and no commit. The agents service resolves the head, and the
commit is written once, when the round's proposals are saved. Round 1 is created with the frozen set's commit
(added while planning, 2026-12-24).

Schema 11 also adds three notification kinds to the existing constraint (each links to the frozen set's page):
- `VERIFICATION_LINKS_READY`, sent to the Author who started the round;
- `VERIFICATION_STOPPED`, sent to every Author and Policy Authority;
- `VERIFICATION_FAILED`, sent to the Author who started the round (the user's decision 3a, 2026-12-24).

## API

New user routes (Express, one endpoint per file in `backend/api/endpoints/verification/`, listed in
`backend/api/routes.ts`). Same session, CSRF and origin rules as today.

| Method | Path | Does |
|---|---|---|
| POST | `/api/frozen-sets/:setId/verification` | `{ requestKey, digest, aiConfirmed }`: starts round 1. 202 with the round; 200 when the same request key was already used. 409 `ROUND_OPEN`, `VERIFICATION_STARTED`, `SET_DIGEST_MISMATCH`, `SET_INTEGRITY_FAILED`, `NOTHING_TO_VERIFY`, `POLICIES_NOT_CONFIGURED`, `OPENROUTER_NOT_CONFIGURED` (only with `aiConfirmed: true`). 503 `AGENTS_NOT_CONFIGURED` |
| GET | `/api/frozen-sets/:setId/verification` | Every round with its proposals, decisions, items, suggestions and copy-ready text |
| POST | `/api/policy-mapping-rounds/:roundId/submit` | `{ requestKey, proposalsDigest, decisions: [{ proposalId, action }], added: [{ obligationId, policyLabel }] }`: all or nothing. Each added link must be in the round's pinned list. 409 `ROUND_CHANGED` if the proposals differ from what the page showed. 200 with the round; `replayed: true` for the same request key from the same person |
| POST | `/api/frozen-sets/:setId/verification/check-again` | `{ requestKey, aiConfirmed }`: the next round at the policies repository's current head. 202 with the round; 200 when the same request key was already used. 409 `ROUND_OPEN`, `VERIFICATION_NOT_STARTED`, `VERIFICATION_PASSED`, and Start's other refusals |

Settled while building submit (Task 6, 2026-12-25):
- An added link names its pinned row by `policyLabel` (`P3`), not by policy obligation id: two policies may use the same
  obligation id, so the id alone could pick the wrong one. The row's full snapshot is in the round.
- Every proposed link is decided exactly once (`DECISION_MISSING`, `DECISION_DUPLICATED`, `PROPOSAL_UNKNOWN`). An added link
  is refused if it repeats a proposed one (`LINK_ALREADY_PROPOSED`) or another added one (`LINK_DUPLICATED`), names an
  obligation not accepted in the set (`OBLIGATION_UNKNOWN`) or a row not in the list (`POLICY_LABEL_UNKNOWN`).
- The read gives each round a `proposalsDigest` over its proposed links; submit sends it back.
- The round keeps the submit's request key (`submit_request_key`, added to schema 11 before release), so a repeat after a
  lost response returns the same round, for its own submitter only. Any other submit of a submitted or RUNNING round is
  `ROUND_NOT_AWAITING_AUTHOR`.
- The frozen set is checked against its digest again at submit (`SET_INTEGRITY_FAILED`).
- `VERIFICATION_STOPPED` goes to every Author and Policy Authority once, the submitter included. It counts the
  obligations with no policy and quotes no obligation or policy text. A PASSED round sends no notice.
- The request body may be up to 1.5 MB (10000 decisions, since carried links add to the proposals, and 2500 added links).

Settled while building Check again (Task 7, 2026-12-25):
- A refused Check again writes nothing. A timed-out round is ended FAILED (`ROUND_TIMED_OUT`, its starter told) in the
  same transaction that creates the next round, so it stays as it was when the new round is refused.
- Links are carried only from rounds that read the same policies repository. The latest decision on a link wins: one
  removed after being confirmed is not brought back. One missing from a round's list and pinned again later comes back.
- The number is the first round that confirmed the link. A link proposed again keeps the new round's quote and reason;
  one only carried keeps the recorded quote, reason and proposer (the Author's own links stay the Author's).
- Carried links are not held to the agents' limit of 5 per obligation. An obligation can have a suggested policy beside
  a carried link; the Author may still remove the link. The ready notice counts suggestions only for obligations with
  no link, and says how many links were confirmed earlier.
- The read gives `canCheckAgain` for an Author.

New internal routes, called by the agents service with its service credential (P-32: Python has no database login).
Settled while building (Task 4, 2026-12-24); both work once, on a RUNNING round, under the round's row lock:
- `POST /internal/policy-mapping-rounds/:roundId/save` with `{ tenant, commit, model, note, policies, proposals,
  suggestions }`: the pinned list (`label`, `policyId`, `policyTitle`, `policyObligationId`, `statement`, `file`,
  `blobSha`, `commitSha`), the checked proposals (`obligationId`, `obligationVersion`, `policyLabel`, `quote`, `reason`)
  and the suggestions (`obligationId`, `label`, `title`, `rule`, `shownSeverity`, `reasons: [{ text, factIds }]`,
  `yamlText`). Node checks every rule again and refuses the whole save on any break: labels `P1…` and `SUGGESTED-1…` in
  order, every row at the save's commit, no `SUGGESTED-` id pinned, no policy obligation pinned twice, each proposal on a
  pinned row with an exact quote, for an accepted obligation of the set at its frozen version, at most 5 per obligation,
  never repeated, a suggestion only for an obligation with no links and citing only its own facts, and a model only if
  it is the one the Author confirmed for the round (with none: no proposals, no suggestions, and a note saying why). It
  moves the round to AWAITING_AUTHOR (writing a Check-again round's commit first) and sends `VERIFICATION_LINKS_READY`.
- `POST /internal/policy-mapping-rounds/:roundId/fail` with `{ tenant, code, message }`, or for
  `POLICY_FILES_UNREADABLE` `{ tenant, code, files: [{ file, reason }] }`, from which Node writes the sentence naming the
  files. An optional `commit` records which commit was read. The codes the server writes itself (`POLICY_COMMIT_UNKNOWN`,
  `AGENTS_UNAVAILABLE`, `ROUND_TIMED_OUT`) are refused. It ends the round FAILED and sends `VERIFICATION_FAILED`.

New agents-service route:
- `POST /v1/policy-mapping-rounds/{roundId}/run` (202), with the round, the pinned commit, the policies repository, and the
  accepted obligations with their frozen facts.
- The GitHub token and the LLM key travel in the request and stay in request scope (as evaluation runs do). They are
  never logged, stored or written to `os.environ`.
- **Settled while building (Task 5, 2026-12-25), in `agents/qivvera_agents/mapping_api.py` and `mapping_job.py`:**
  - The body is checked strictly: a round 1 (`ref: COMMIT`) names its commit, and a Check-again round (`ref: HEAD`) names none.
    The model key comes with the confirmed model, and only with it. One job per round at a time; the answer is 202 at once.
  - **One model call per batch, never repeated** (AGENTS.md: no automatic retries for AI suggestions). If any batch fails, the
    whole round fails and nothing is saved, so no obligation looks as if it had no policy only because its batch failed. The
    Author uses Check again. Whether a failed batch may be asked again is open for the user (Checkpoint B).
  - Code's thrown-away links and suggestions are summed up in the round's `note` (500 characters): how many, and why.
  - A round with a confirmed model fails with `EXTERNAL_AI_DISABLED` when this deployment has external AI switched off. It never
    falls back to a round without AI, which the Author did not choose (as evaluations do).
  - Every round ends with one call to the backend, a save or a fail. A save is never sent twice. If its answer is lost, a fail
    (`SAVE_FAILED`) is sent instead, which the backend refuses if the save did land. When the backend says the round is no
    longer the job's (`ROUND_NOT_RUNNING`, `ROUND_TIMED_OUT`, `ROUND_NOT_FOUND`, `TENANT_MISMATCH`), nothing more is sent.
  - The job's fail codes: `EXTERNAL_AI_DISABLED`, `POLICIES_READ_FAILED` (GitHub's code in the sentence), `POLICY_FILES_UNREADABLE`
    (a file over 256 KB is refused by its size, never downloaded), `POLICIES_TOO_LARGE`, `POLICY_TEXT_INVALID`,
    `POLICY_OBLIGATION_DUPLICATED`, `POLICY_ID_RESERVED`, `POLICY_SHA_INVALID`, `MODEL_FAILED`, `ANSWER_INVALID`, `SAVE_REFUSED`,
    `SAVE_FAILED` and `JOB_FAILED`. Each message is a fixed sentence holding only codes and type names, never an exception's text.
  - The agents service refuses request bodies over 1 MB, so a very large frozen set fails at start with `AGENTS_UNAVAILABLE`
    (`BODY_TOO_LARGE`). Not raised for now.

## The Policy Analyst's new job (widened, not a new agent)

- **Input:** the accepted obligations (title, statement, acceptance criteria, components, APIs, the statements of their
  frozen facts) and the pinned policy list. Each policy obligation is labelled `P1`, `P2`, … with its policy id, title,
  statement and `appliesTo`. All of it goes in one `data_block`, as untrusted data.
- **Hints:** any policy id that a Policy Analyst fact from part 1 named. These are only hints.
- **No tools.** Everything it needs is in the message.
- **Output:** for each obligation, either links `[{ "policy": "P3", "quote": "…", "reason": "…" }]` or a suggestion
  `{ "title", "rule", "severity", "appliesTo", "reasons" }`.
- **Code checks:** labels, exact quotes, no `SUGGESTED-` ids, at most 5 links per obligation, the exact keys only.
- **Batching:** large sets are sent in batches of at most 30 obligations per call.
- **Settled while building (Task 2, 2026-12-24), in `agents/qivvera_agents/policy_mapping.py`:**
  - In each batch the obligations are labelled `O1`, `O2`, … and their frozen facts `F1`, `F2`, …; a suggestion's reasons
    cite these `F` labels, and code keeps the real fact ids.
  - The answer is `{ "obligations": [{ "obligation": "O1", "links": [...] }, { "obligation": "O2", "suggestion": {...} }] }`.
    It must name every obligation of the batch exactly once, each with links or a suggestion, not both and not neither.
    Otherwise, or with an unknown key, more than 5 links or a severity not written `low`/`medium`/`high`/`critical`, the
    whole answer is invalid.
  - A single wrong link (unknown label, a `SUGGESTED-` id, an inexact quote, the same link twice) is thrown away with its
    reason; the rest of the answer stays. So is a suggestion that cites a fact of another obligation. An obligation left
    with nothing simply has no proposal.
  - Code numbers the suggestions `SUGGESTED-1`, `SUGGESTED-2`, … across the whole round. Their YAML keeps that label as a
    placeholder id, with a comment telling the owner to replace it. The pinned list refuses a policy or obligation id that
    starts with `SUGGESTED-` (`POLICY_ID_RESERVED`), so a suggestion pasted in unchanged is named on the next round.
  - The pinned list fails the round, never cut or guessed, with: `POLICIES_TOO_LARGE` (more than 500 policy obligations,
    or 500 or more policy files, where the reader stops), `POLICY_TEXT_INVALID` (an empty id, title or statement, one so
    long that the reader may have cut it, or a file path over 500 characters), `POLICY_OBLIGATION_DUPLICATED`,
    `POLICY_ID_RESERVED` and `POLICY_SHA_INVALID`.

## Screens

On the frozen set page (`frontend/src/registration/FrozenSetPage.tsx`) there is a new **Verification** section:
- **Not started:** "Start verification" (Authors only), with one sentence on what happens.
- **RUNNING:** progress. The page asks again every few seconds, as other running work does.
- **AWAITING_AUTHOR:** one row per accepted obligation.
  - It shows the proposed links, each with the policy's own words and the AI's reason, and Confirm or Remove.
  - "Confirm all unchanged" appears when there are unchanged links.
  - **+ Add policy** opens a searchable list of the round's pinned policy obligations (id and exact words).
  - One **Submit** button.
- **PASSED:** "All N accepted obligations rest on a policy." Test coverage is not built yet, and the page says so.
- **STOPPED:** "Indeterminate: no policy" for each obligation, with its suggested policy, a **Copy text** button for
  the YAML, and **Check again**.
- **FAILED:** the reason, and the action that can follow.
- **Rounds list:** every earlier round, read-only.

Results are bound to the page's visit, set and round, as elsewhere. An old response never changes a newer page or
dialog.

Settled while building the section's first part (Task 8, 2026-12-25), in `frontend/src/registration/VerificationSection.tsx`:
- The AI box starts unticked for every round and names the model. With no model there is no box.
- Check again is offered wherever the server allows it: a failed round, a stopped one, or one with no answer for 60
  minutes. Someone who is not an Author is told that an Author can.
- Where a start would be refused (no policies repository, no agents service, a set that fails its digest, an archived
  application) the page says why and offers no button.
- A lost answer is never repeated by the page. A second press sends the same request key, unless what is stored has
  moved to a new round or a new state, which ends that attempt.

Settled while building the section's second part (Task 9, 2026-12-25):
- Nothing is preselected. Each link has a Confirm and a Remove choice; Submit stays off until every one is chosen, and
  the page says beforehand how many obligations will have no link, so the round will stop.
- A suggested policy is also shown while the round waits, on an obligation with no link, so the Author can weigh it
  before adding a link by hand.
- The read gives `canSubmit` (an Author, a round waiting, the application in use). Without it the links are read-only.
- On `ROUND_CHANGED` the page says nothing was saved, reads the round again and clears the choices.
- A submit refused because the round was already submitted (another Author was first) says these choices were not
  saved. A refusal stays on screen even when reading again shows the round has moved on.
- Every link shows its policy's id and title. When two pinned policies use the same obligation id, the control names
  carry the policy id too.
- Everyone with a role sees the links, the suggestions and can copy their text.

Settled by looking at the screens in a browser (Task 10, 2026-12-25):
- The AI confirmation reads as one sentence beside its box.
- There is space between Check again and the record below it, and earlier rounds print at the normal size.
- The frozen set page wraps its digest and commit ids, so it does not scroll sideways at 360px.

## Tech Stack

Unchanged:
- Node `>=22.16 <23`, TypeScript strict, Express 5, PostgreSQL 17;
- React 19 + Vite + TanStack Query (retry off), Vitest;
- the Python agents service (FastAPI, LangGraph fixed workflow).

No new dependencies.

## Commands

```
npm run check                      # syntax, types, frontend tests, backend tests (PostgreSQL in Docker)
npm --prefix backend run test:agents   # Python agents tests (pytest), with PostgreSQL
npm --prefix backend run test:postgres # PostgreSQL suites
npm --prefix frontend test         # Vitest only
PATH=<node22>:<.venv-browser>/bin:$PATH npm --prefix backend run test:browser   # native browser suites
```

## Project Structure

```
backend/server/evaluation/schema-v11.sql          # the tables and notice kinds above (add-on ledger, not backend/migrations)
backend/server/evaluation/migration.mjs           # lists version 11
backend/server/evaluation/policy-mapping.mjs      # start, read, submit, check again, internal save/fail
backend/api/endpoints/verification/*.ts           # one endpoint per file
backend/api/endpoints/internal/policy-mapping-*.ts
agents/qivvera_agents/policy_mapping.py           # the round job: read policies, call the Policy Analyst, check, save
agents/qivvera_agents/prompts.py                  # the Policy Analyst's mapping instructions
frontend/src/registration/VerificationSection.tsx # the section above, used by FrozenSetPage.tsx
backend/test/policy-mapping*.test.mjs, agents/tests/test_policy_mapping.py, frontend/src/registration/verification-section.test.tsx
```

## Code Style

As the existing code. Endpoints are thin, and the service does the work:

```ts
/**
 * POST /api/frozen-sets/:setId/verification — { requestKey, digest }: starts round 1 of the policy check for this exact
 * set. Author on the application. 202 with the round; 409 VERIFICATION_STARTED or SET_DIGEST_MISMATCH.
 */
export const startVerification = defineEndpoint({
  params: idParams('setId'),
  async handle({ services: { verification }, params, session, readBody }) {
    return reply(await verification!.start(params.setId, await readBody(), session), 202);
  }
});
```

Error codes are upper case with a plain-English message that says what to do next. Comments say why, not what.

## Testing Strategy

- **Node (PostgreSQL)**, one database per test:
  - start, read, submit and check again;
  - at most once per request key;
  - a digest mismatch is refused;
  - one open round at a time;
  - the triggers refuse updates and deletes;
  - all-or-nothing submit;
  - `ROUND_CHANGED`;
  - notices written in the same transaction;
  - **a cross-tenant negative test for every new route**: a person from another tenant gets 404 and learns nothing.
- **Python (pytest)**, using the VendorPay policies fixture (`fixtures/pr-assurance/vendorpay-policies-e408884.json`):
  - a scripted model answer is checked;
  - wrong labels, inexact quotes and `SUGGESTED-` ids are thrown away;
  - batching;
  - a failure ends the round FAILED;
  - the token and the key never appear in logs or saved rows.
- **Vitest:** each section state, Confirm and Remove, Submit, Copy text, and an old response not changing a newer page.
- **Native browser:** one suite for start → confirm → STOPPED → Check again → PASSED, using a scripted agents service.
  - Several existing native suites already fail on old steps since the redesign. That is not caused by this module. The
    new suite must pass on its own, and the report says which old ones still fail.
- **By hand:** VP-184 PR #7 with a real model, to judge the quality of the proposals and suggestions. This is not in CI.

## Boundaries

- **Always:**
  - The tenant comes from the session.
  - Every link is confirmed by the Author.
  - Snapshots go into the rows.
  - Fail closed.
  - Commit each verified slice on `feat/verification-workflow`.
- **Ask first:**
  - Changing any part-1 behaviour (review, freeze, versions).
  - Any new dependency.
  - Any write outside Qivvera's own database.
- **Never:**
  - Write to the policies repository.
  - Feed a suggestion to the profile rules.
  - Change a frozen set or an ended round.
  - Put secrets in logs, rows or responses.
  - Commit or revert `docs/obligation-workflow.md`.
  - Touch myDiya.

## Success Criteria

1. On a frozen set, an Author can start verification once. A second start with the same request key returns the same
   round; a different key is refused while a round is open.
2. Each accepted obligation shows its proposed links with the policy's exact words. Every link the Author confirms
   names a policy obligation that exists at the round's commit, with its snapshot stored.
3. A round where any accepted obligation has no confirmed link ends STOPPED. The page shows "Indeterminate: no policy"
   with a suggested policy and copy-ready YAML, and every Author and Policy Authority gets one notice.
4. A round where every accepted obligation has a confirmed link ends PASSED, and nothing further runs in this module.
5. Check again reads the policies repository's current head, makes a new round and keeps every earlier round unchanged.
6. A digest mismatch, an unknown policies commit, an unreadable repository or an invalid AI answer gives FAILED with a
   reason, never a guessed result.
7. No route accepts a tenant, an application or a person from the request. Every new route has a passing cross-tenant
   negative test.
8. `npm run check`, `test:agents` and the new browser suite pass.

## Out of Scope (Deferred)

| Item | Where |
|---|---|
| Finding existing test cases and scripts | `test-coverage` |
| The plan, its approval, trial runs against a suggested policy (D23) | `verification-plan`, `test-execution` |
| Starting a new version after a freeze | A later change (decided 2026-12-24) |
| Writing anything to the policies repository | Never (D20) |
| Live push of progress | Polling, as elsewhere |

## Open Questions

1. ~~After a freeze, no new version can be started.~~ **Decided by the user, 2026-12-24:** for the MVP, the ways out
   after a freeze are Check again or a new PR commit. Lifting the rule is a later change.
2. ~~Where are links confirmed?~~ **Decided by the user, 2026-12-24 (25a):** after the freeze, by the Author, on the
   frozen set page.
3. ~~May the Author add a link by hand?~~ **Decided by the user, 2026-12-24 (26a):** yes, from the round's pinned list
   of real policy obligations.

No open questions remain.
