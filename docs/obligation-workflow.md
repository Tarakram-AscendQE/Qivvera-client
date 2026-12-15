# Obligation workflow: what is built

For: developers and operators. Spec: `spec/obligation-workflow/`. Progress: `tasks/obligation-workflow/todo.md`.

## Switching it on

| Setting | Meaning |
|---|---|
| `QIVVERA_OBLIGATION_WORKFLOW_ENABLED=true` | Adds the registration routes; `/api/workspace` reports `capabilities.obligationWorkflow`, gives each application `policyAuthorities` (how many active accounts hold POLICY_AUTHORITY on it, a count, never who) and counts `applicationSummary.withoutPolicyAuthority` (null when switched off) |
| `QIVVERA_CREDENTIAL_KEY` | 32 random bytes, base64. Encrypts every integration secret (the same key as PR assurance). Without it, registration answers 503 `CREDENTIAL_KEY_NOT_CONFIGURED`. |
| `QIVVERA_EMBEDDING_MODEL` | Optional, default `text-embedding-3-small`. Recorded with the embedding consent. |
| `QIVVERA_INDEX_SEARCH_SEMANTIC` | Optional. Change-capture search also embeds the typed search text (see Change capture). On when unset or exactly `true`; any other value (`false`, a typo, empty) turns it off. |

**Every environment running this build needs `npm run migrate` first.** The tenant schema check now includes the
obligation-workflow add-on (`evaluation_migrations`), so an unmigrated tenant answers 503
`TENANT_SCHEMA_OUT_OF_DATE`. This applies even with the feature switched off.

## Registration (built)

1. `POST /api/registrations/check` with the integrations checks each one live and saves nothing:
   - development, policies and automation repositories, each with its own PAT;
   - Jira Cloud;
   - Xray Cloud, **optional**: left out, it is not checked or saved, the XRAY index is skipped
     (`XRAY_NOT_CONFIGURED`) and the integrations read it as `NOT_CONFIGURED`. Sent at all, it is checked in full.
     It can be added later with `PATCH /api/applications/:id/integrations`;
   - OpenRouter.
2. `POST /api/registrations` checks again. Only if every integration sent passes (all but Xray are required;
   a missing one is `INTEGRATIONS_INCOMPLETE`) does it save, in one transaction:
   - the application;
   - each integration, with its secret encrypted;
   - the registrant's Author role;
   - the embedding consent, if given.
3. `GET`/`PATCH /api/applications/:id/integrations` read the status (never secrets) or replace some integrations.
   A section sent with its secret empty keeps the saved secret, but only for the same destination (the same
   repository; the same Jira site and account; OpenRouter). A changed destination answers 400 `SECRET_REQUIRED`
   before any outside call; a saved secret that cannot be decrypted answers 409 `SECRET_UNREADABLE`. Xray is not
   kept (its client ID is part of its key). A development section sent without an API description keeps the saved one.
4. `PATCH /api/applications/:id` (`{ name, description }`) renames an application or changes its description: an
   Author on the application, not archived; `DUPLICATE_APPLICATION` (409) as at registration; recorded as
   `APPLICATION_UPDATED`. Ids, changes and history are untouched. The workspace's "Edit application" menu item opens
   the registration form filled in with the saved details (`#/applications/:id/edit`) and sends only what changed.

With this flow on, an application can only be created through `POST /api/registrations`. The older routes
`POST /api/applications` (a bare record) and `POST /api/applications/:id/github` (the three-repository PR-assurance
connection) answer 409 `REGISTRATION_REQUIRES_INTEGRATIONS` and write nothing. With the flow off they work as before,
because they are then the only way to register an application.

Security rules, each covered by tests (`test/integrations.test.mjs`, `test/evaluation-*.test.mjs`):
- **Fixed hosts:** `api.github.com`, `<name>.atlassian.net` only, `[region.]xray.cloud.getxray.app` and
  `openrouter.ai`. Redirects are refused, and every request has a timeout and a response size cap. A typed Jira
  address that is anything else is refused before any request.
- **Secrets:** AES-256-GCM, bound to the application and the integration kind. They are never returned, logged,
  exported or written to activity. The Xray client ID is shown only by its last four characters.
- **Rate limit:** checks call outside services, so they are limited to 20 per user per 10 minutes, across check,
  register and update.
- **Roles:** reads need a role on the application, and changes need Author on it. An archived application can't
  be changed.
- **Tenants:** another tenant's application id answers 404, including through `start.mjs`.
- **Delete change:** a change made by mistake is *archived*, never erased: `POST /api/changes/:id/archive` (and
  `/restore`), Authors and Policy Authorities, with an optional reason. It is stored as one `CHANGE_ARCHIVED` /
  `CHANGE_RESTORED` activity record (no migration), so who, when and why are in Activity. A deleted change leaves
  the lists, the counts and the pull-request page's change list, and every write to it is refused with
  `CHANGE_ARCHIVED` (409) until it is restored; its page stays readable. It is refused with `CHANGE_BUSY` (409)
  while an evaluation (queued, indexing, analysing) or a check (queued, running) of it is running. Requirements,
  evaluations, frozen sets and evidence are untouched, and the export still includes it. Restored from the
  **Archived** filter on the Changes page or the application page. The web database role needs SELECT on `activity`
  (the audited runtime contract already grants it).

## The registration page (built)

With the flag on, **+ Register application** opens `#/register-application`:
- six sections (Xray optional: sent only when its client ID or secret is filled in, otherwise shown as
  "Not connected" after the check) and a processing consent, each card with a status chip, and a sticky
  "Review and register" card with the progress, one row per integration, **Check access** and **Register Application**.
  Xray and the Jira issue-type mapping start collapsed; their fields are still part of the form;
- **Register Application** stays disabled until **Check access** has passed for exactly the values on screen;
- secrets stay in password fields and are cleared after saving.

Tests: `frontend/src/registration/registration-page.test.tsx` and the native browser suite
`test/registration-browser.py`.

## Change capture (built)

With the flag on, **+ New change** on an application opens `#/applications/:id/capture-change`:
- **From Jira:** `GET /api/applications/:id/jira/issues?q=` searches, then
  `POST .../changes/jira-preview` reads one issue into a preview, then `POST .../changes { previewId }` creates the
  change.
  - **Search is index first.** The application's indexed issues (`rag_jira_stories`, `rag_jira_bugs`,
    `rag_jira_incidents`) answer first: an exact key, then all words in the summary, then all words in the indexed text
    (case-insensitive substring; `%`, `_` and `\` are plain text; at most 6 words). Words alone send nothing anywhere.
  - **Meaning is on, and sends the typed text out.** Searching by meaning sends the typed text (only the text, 1–100
    characters) to the embedding provider. The EMBEDDING consent's wording (Jira, Xray and API text, for indexing) does not
    name search text. It runs only when all of these hold: `QIVVERA_INDEX_SEARCH_SEMANTIC` on the backend is unset or
    exactly `true` (set it to `false` to stop it), the agents service is configured with embeddings on, the application's
    EMBEDDING consent stands, and the application has indexed rows (an application with none embeds nothing). The
    evaluation agents already search the same tables by meaning under the same consent and switch. Then the text is embedded through
    `POST /v1/embed-query` and rows from the same embedding model with cosine similarity of at least 0.3 join the list
    (`MIN_SIMILARITY` in `agents-store.mjs`; uncalibrated, so tune it on real queries). Otherwise the word matches answer.
  - **Live Jira is the fallback:** when the application has no indexed issues (`NO_INDEX`), nothing matched
    (`NO_MATCH`), or the index failed (`INDEX_ERROR`), the same search runs against Jira (JQL, as before). The answer
    is `{ issues, source: 'INDEX' | 'JIRA', indexedAt?, semantic?, fallback? }`; `fallback` is absent when Jira was asked
    for. `?source=jira` skips the index and embeds nothing; any other `source` value is refused.
  - **Index rows can be out of date.** They are as fresh as the last index pass (`indexedAt`), and only the mapped
    story, bug and incident types are indexed. Preview and create always read live Jira, so a stale row cannot be
    imported unseen.
  - Every index search, with or without meaning, counts against its own bucket (`index-search`, 120 per 10 minutes per
    person; 429 `RATE_LIMITED` past it). Only the Jira fallback and `source=jira` use `jira-read`. The typed text is
    never logged by either service.
  - The preview belongs to the person who asked, for 10 minutes.
  - On create, the issue is read from Jira again. If it changed, the answer is 409 "preview again".
  - Confirming the same preview twice returns the same change. Two at once still create one.
- **Form:** `POST .../changes { form }` with title, intent, type, components, acceptance criteria and related
  issues.
- **Storage:** the change, its details (`change_details`) and, for Jira, the exact snapshot and issue version
  (`change_jira_imports`) are written in one transaction (schema v2 of the add-on).
- **Check order:** application (404) → role on it (403) → archived (409) → input → rate limit → decrypt → Jira.
  For search: role → input → `index-search` limit → index → (only if Jira answers) `jira-read` limit → decrypt → Jira.
  So nobody without access ever causes a Jira call.
- **Security:** Jira text is untrusted data. Rich text is converted to plain text with depth and size caps. Search
  text is quoted in JQL with `\` and `"` escaped, and values are cut to a change's limits with a visible note.

## PR evaluation (built)

Each change page shows its application's imported pull requests in place (PR assurance: number, title, latest
evaluation, branch, head commit, import details, Open, Open on GitHub, Re-import); the **Pull requests** button
returns to them and reads them again. With the obligation workflow on, **Pull requests** is the header's main
(primary) action, in the last place, and **Run assurance** is not shown; the sidebar also leaves out **PR assurance**
(its pages stay reachable). With the workflow off, the header and sidebar are as before. The pull request whose head is the revision's declared commit is marked;
imported pull requests are not linked to a change in the records, so the list is not filtered. From there,
**Evaluate a pull request** opens the evaluation page (`#/applications/:id/pulls`).

**Open** on a pull request there follows the dynamic flow for that change, not the PR assurance run. A pull request
with an evaluation for this change (in progress, awaiting review or frozen) opens that evaluation directly
(`#/evaluations/:id`). One that still needs an evaluation (none yet, failed, or new commits) opens its PR page
(`#/changes/:changeId/pulls/:number`). With the obligation workflow on, each card shows this flow's status for the change, read live
(`GET /api/applications/:id/pulls`); an evaluation made for another change does not count. The page shows the
pull request at its live head and three steps, each linked to its screen: **Evaluate** (`#/evaluations/:id`) →
**Review obligations** (`#/evaluations/:id/review`) → **Freeze obligation set** (`#/frozen-sets/:id`). An Author
starts the evaluation there, for this change only, after the AI-processing confirmation that names the model
(`POST /api/changes/:id/evaluations`, below). The evaluation page links back to its change.

The list page:
- **List:** `GET /api/applications/:id/pulls` reads open pull requests from the development repository with that
  application's own token. Each shows a status for its **current head commit**: Needs evaluation, Evaluation in
  progress, Obligations frozen, or New commits since evaluation.
- **Evaluate:** the panel names the change, shows the full commit SHA and asks for the AI confirmation that names the
  OpenRouter model. `POST /api/changes/:id/evaluations { pullNumber, expectedHeadSha, aiConfirmed, requestKey }`:
  - reads the pull request live. It must be open and in the registered repository, and still at the SHA the page
    showed; otherwise 409 `PR_HEAD_CHANGED`.
  - in one transaction: records the AGENTS consent, creates (or reuses) the change revision whose source is that SHA,
    supersedes the change's open evaluation, and writes the evaluation as QUEUED with its first event.
  - at most once per request key. The same key with other inputs gets 409 `REQUEST_KEY_REUSED`. Two different starts
    at once leave one open evaluation; the other gets 409 `EVALUATION_IN_PROGRESS`.
- **Progress:** `#/evaluations/:id` polls `GET /api/evaluations/:id/events?after=<last seq>` every 2 s until the
  evaluation is final. Authors can cancel (`POST /api/evaluations/:id/cancel`).
- **Storage (schema v3 of the add-on):** `evaluations`, `evaluation_steps`, `evaluation_events`. A trigger keeps an
  evaluation's PR, commit, change and consent fixed and refuses any change to a final evaluation (FROZEN, CANCELLED,
  SUPERSEDED). Events are append-only.
- **Roles:** capture and evaluate also need today's workspace Author role (P-25: existing screens keep workspace roles),
  on top of the Author role on the application.
- Evaluations stay QUEUED until the agents service (Phase 4 onward) picks them up.

## Indexing (built)

The agents service (`agents/`, Python) indexes each application's sources. The backend asks it for a pass; it
never builds an index itself.
- **When:** right after registration (best effort), and with **Index now** in the Indexes panel on the pull requests
  page (`POST /api/applications/:id/index`, Author). Each Evaluate will also index incrementally (with the agents).
- **What:** five sources, each its own `index_runs` row: the code graph (Neo4j, base of the default branch plus a
  per-evaluation overlay), the policy graph (Neo4j), the API description (optional, on the development
  repository), and Jira and Xray history (pgvector collections). A failed or skipped source is recorded and
  shown; the others still run.
- **API description:** the registration form offers two sources, an uploaded file or pasted text. The server
  also still accepts `apiSpecPath`, a file on the default branch read again whenever it changes, so applications
  registered that way keep working; the form no longer offers it. `apiSpec` is a copy of an OpenAPI document saved with the application:
  `{ source: 'UPLOAD', name, text }` for an uploaded `.yaml`, `.yml` or `.json` file, or `{ source: 'TEXT', text }`
  for pasted text. Sending both is refused. A saved copy must be UTF-8, at most 512 KB, and declare `openapi:` or
  `swagger:`; it does not follow the repository. Its text goes only to the agents service for indexing, never back
  to the browser. Its rows are labelled `upload:<name>` or `pasted-text`. Switching source re-indexes them under
  the new label. The three integration endpoints accept bodies up to 1.5 MB (`INTEGRATIONS_BODY_LIMIT`).
- **Status:** `GET /api/applications/:id/index-status` (any role): each source's latest run and the last 20 runs.
- **Embeddings** (Jira, Xray and API text to OpenAI) need two things: the application's EMBEDDING consent from
  registration, not withdrawn, and `QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED=true` plus a key on the agents service:
  `OPENAI_API_KEY` for the default provider, or `QIVVERA_EMBEDDINGS_PROVIDER=openrouter` with `OPENROUTER_API_KEY`
  (the same `text-embedding-3-small` model through OpenRouter; vectors are interchangeable). Set the same
  `QIVVERA_EMBEDDINGS_PROVIDER` on the backend so new consents name the provider that receives the text. Each
  provider reads only its own key variable: an OpenRouter key (`sk-or-v1-…`) under `OPENAI_API_KEY` is refused by
  OpenAI with a 401. Q7 is answered yes (P-37); without the switch and key those three sources show **Skipped**.
- **Configuration:** `QIVVERA_AGENTS_URL` and `QIVVERA_AGENTS_SERVICE_TOKEN` on the backend (both or neither). The
  tenant's Neo4j: `QIVVERA_STORE_PASSWORD=… npm run stores -- bind-graph --uri bolt://host:7687 --user neo4j`
  (the password is stored encrypted for that tenant only). See `docs/local-docker.md`.
- **Security:** the tenant in the request comes from the server, never the browser. Secrets are decrypted for that
  one request and sent only to the fixed agents address. Agent-written SQL is held to one application by its
  connection (P-29); graph reads are READ transactions with refusals and caps (P-30).

## The agents (built)

After **Evaluate**, the backend starts the evaluation's run on the agents service (`POST /v1/evaluations/{id}/run`,
best effort; the evaluation page shows what happens). The run is a fixed LangGraph graph (spec §3):
read the PR at its head SHA → re-index (with this PR's code-graph overlay) → Change Analyst → four lenses in parallel
(Business, Policy, Risk Historian, API Contract) → Obligation Writer → validation (code checks and the Critic) → one
speculation step (below) → publish. The Change Analyst also does the code-impact job (P-35), and the Test Coverage
Analyst is switched off (P-36), so there are eight model agents in all: Change Analyst, the four lenses, the Writer, the
validation Critic and the speculation Critic.
- **Saved:** every step attempt (at most 3), every tool call, every piece of evidence an agent saw (labelled E1, E2 …
  with its exact text), every fact and its quotes, every candidate and flag. The evaluation page shows the steps.
- **Checked by code:** a fact is kept only if each quote is in its cited evidence exactly (case and spacing count);
  a candidate must cite existing facts; duplicates are dropped; uncovered requirements are flagged.
- **Safe tools:** one guard decides what an agent may call (it may only read), at most 50 calls; SQL passes a parser
  gate and runs as the tenant's read-only login scoped to one application (P-29); graph reads are READ transactions
  (P-30); Jira and Xray go through the read-only MCP server with credentials added by code.
- **Publish:** the agents service calls `POST /internal/evaluations/:id/publish` (service token, served tenant only,
  once). Each valid candidate becomes a DRAFT obligation through today's code (P-31): proposed by the person who
  asked for the evaluation, so they cannot approve it themselves; criticality MEDIUM until an authority sets it; the
  agents' severity, title, criteria and facts are kept beside it. The evaluation then awaits review.
- **Real model calls** need `QIVVERA_EXTERNAL_AI_ENABLED=true` on the agents service (allowed by P-37). Without it an evaluation
  ends **Failed: external AI is switched off**, and nothing is sent to a model. Tracing variables (LangSmith) stop the
  agents service from starting.
- **Speculation** (one step between validation and publish; spec `SPEC-speculated-obligations.md`). **One deep Critic agent**
  (`agent.speculation_critic`, the lenses' read-only tools, at most 50 calls) says what this change may need that no source
  states, looks into each idea, and keeps it only if, after looking, it still thinks the idea may be required; it writes what
  it checked. (Before 2026-12-15 a separate no-tools Speculator raised the ideas; evaluations made then still show their
  two recorded steps.) The agent that raises an idea also judges it, so code screens every idea afterwards: copies of a
  candidate or an earlier idea, and ideas naming a fact that does not exist, are dropped or not saved, and at most 10 are kept.
  **A Critic's keep is an opinion, not evidence:**
  it creates no fact, quote, citation or obligation, and nothing here is counted as support for anything.
  - **Switch:** `QIVVERA_SPECULATION_ENABLED` on the agents service, exactly `true` or `false`, on when not set; any
    other value stops the service from starting. Off records the step as SKIPPED (`SWITCHED_OFF`) and changes
    nothing else: with it off every earlier test passes as it did.
  - **Never fatal:** the step, if it fails three times, is recorded and the run still publishes. The review page then says
    "not validated" (or "switched off"), shows no idea, and says why. A resumed run does not ask the models again.
  - **Leads:** the Critic is also told the claims the lenses could not quote (the `DROPPED_CITATION` flags: at most
    30, 500 characters each). The agents service has no database login (P-32), so they come from a read-only internal
    route, `POST /internal/evaluations/:id/leads/list` (service token, served tenant only).
  - **Saved once:** `POST /internal/evaluations/:id/speculations` (service token, served tenant only) stores every idea
    with the Critic's verdict while the evaluation is still ANALYSING, and only once per evaluation. Code sets the
    status from the verdict, never the model: a kept idea is **PROPOSED** with the Critic's reason, concern and what it
    checked; a dropped one is **DROPPED** with who dropped it (code or the Critic) and why. The text of an idea can
    never be edited afterwards (a database trigger). Saving tells nobody and creates no obligation.
  - **The Critic's reads cannot become evidence:** its tool calls are recorded like every agent's, but a source only
    the Critic fetched is not found by `evidence/lookup`, and `facts/save` refuses a fact that cites it
    (`CITATION_INVALID`). What a lens also fetched stays citable.
  - **Publish** writes one `SPECULATION_READY` notice to the person who asked for the evaluation, in the same
    transaction, only when at least one idea is PROPOSED.

**When a run goes wrong:** a FAILED or INTERRUPTED evaluation can be replaced by **Evaluate again** at the same
commit (it starts from the same change); a running one cannot. A run that shows no sign of life for 30 minutes (the
agents service restarted) or that could not be started is marked INTERRUPTED when its page is next read, with the
reason in its timeline. Every tool call is a heartbeat.

**Known limits (recorded, not built):**
- The spec's publish backstop (a status read that finds validation done and nothing published publishes then) is
  not built; a publish that fails three times ends the evaluation FAILED, and Evaluate again starts over.
- A step that used all 3 attempts cannot be resumed; Evaluate again.
- Reading the PR fetches each text file through GitHub's API (up to 3000 per evaluation, plus the base graph when the
  default branch moved). A 5,000-requests-an-hour token can run out after a few evaluations of a large repository.
- Within one tenant, graph values returned as plain values cannot be attributed to an application (P-30).

## Review and the frozen set (built)

- **Review** (`#/evaluations/:id/review`): every obligation of the evaluation with its facts, their exact quotes and
  the evidence they came from, the validation flags and the candidates that were dropped. Built on today's review:
  Authors submit, withdraw and add obligations by hand; Policy Authorities accept, reject or ask for clarification,
  always with a reason, and never on what they proposed or edited. Accepting sets the authority's criticality (the
  agents' severity is only shown beside it). Application roles are checked first; workspace roles still apply.
- **Send all for review.** An Author on an open evaluation sees a "Send for review" panel between the progress summary and the quality
  card. Its button, "Send all N for review", sends **every draft** in one request, `POST /api/evaluations/:id/submit-for-review`
  with `{ expected: [{ id, version }] }`, the drafts and versions the page showed: the agents' drafts, the hand-made ones and a
  speculated obligation the Author took back. Each goes through the ordinary submit, so every rule that applies to one applies to
  all, and the send is **all or nothing**: if one cannot be submitted (no source, imported draft, stale revision) none is, and the
  answer is that obligation's own code and reason with its title named. The drafts must match the current drafts exactly
  (`409 OBLIGATIONS_CHANGED`; `409 NOTHING_TO_SUBMIT` when none is left), which is also what makes a repeat or a double click harmless.
  The Policy Authorities get **one** notice for the batch. Not included: an obligation the authority sent back with a question (the
  Author answers it and sends it alone) and kept speculated ideas nobody has submitted (an idea is not an obligation until an
  Author submits it with a note). Tests: `evaluation-submit-all-http.test.mjs` (including two simultaneous sends and the
  cross-tenant refusal in `evaluation-http.test.mjs`), `notification-text.test.mjs`, `review-ui.test.tsx`, and the native
  `review-browser.py`.
- **A hint when nobody can decide.** The review payload carries `reviewers: { policyAuthorities }`, the number of other active people
  with the Policy Authority role on the application (counted with the query the notices use, without the signed-in person). When it
  is 0 an Author is told, beside the button, that nobody can decide on the obligations or be told when they are sent, and to ask a
  workspace administrator for the role; an Author who is also the Policy Authority is told they are the only one. Sending is still
  allowed. The hint is not shown to anyone who is not an Author, for a finished evaluation, or by an older server that sends no count.
- **Notifications** (`#/notifications`, and a count on the header bell). The review loop is announced in both directions,
  and each person sees only their own:

  | Event | Who is told | Kind |
  |---|---|---|
  | Agents publish the drafts | the person who asked for the evaluation | `REVIEW_WAITING` |
  | Agents publish with kept speculated ideas | the same person (only when at least one is kept) | `SPECULATION_READY` |
  | An obligation is submitted for review | every Policy Authority on the application, except the actor | `REVIEW_WAITING` |
  | An Author sends all drafts for review at once | the same Policy Authorities, one notice for the whole batch | `REVIEW_WAITING` |
  | A question is answered (submitted again) | the same Policy Authorities | `CLARIFICATION_ANSWERED` |
  | A Policy Authority asks a question | the obligation's proposer | `CLARIFICATION_ASKED` |
  | An obligation is accepted or rejected | the proposer, while they still hold a role on the application | `OBLIGATION_ACCEPTED`, `OBLIGATION_REJECTED` |
  | An Author withdraws an obligation from review | every other Policy Authority on the application | `OBLIGATION_WITHDRAWN` |
  | The set is frozen | every Author on the application | `SET_FROZEN` |

  A decision or withdrawal and its notice are saved in one transaction, so one is never saved without the other. A notice
  is a short plain-text line (the obligation's title, the pull request, and for a decision the criticality and the first
  200 characters of the reason); it never replaces the history, which stays the record. It is information only: reading or
  ignoring one creates no authority, evidence or disposition. Email and live push are not built; the bell asks again on
  load, on every page change, when the tab becomes visible and after "Mark read", with no timer.
- **Freeze** (`POST /api/evaluations/:id/freeze`, Policy Authority): only when every obligation is accepted or
  rejected, and only for the obligations and versions the page showed. The frozen set is canonical JSON (the
  decided obligations, their evidence digests, the head and base SHA, the model and the index versions) with its
  SHA-256, checked again on every read and download (`#/frozen-sets/:id`, `GET /api/frozen-sets/:id/export`). The
  database refuses any change to it, and the evaluation becomes FROZEN. A new commit needs a new evaluation.
- **Agent-speculated obligations** (a dashed section on the review page, "Agent-Speculated Obligations"). Every kept
  idea is shown as an AI opinion with **no evidence**: its statement, the Critic's four answers (why it kept it, its
  concern, what it checked, what would confirm it), and, folded, why it was raised and what submitting it would create.
  The ideas are **not with the Policy Authority** and appear in no queue or notice until an Author acts:
  - `POST /api/evaluations/:id/speculations/:sid/submit` (Author, `{ note }`, 10 to 2000 characters once trimmed)
    creates an obligation through today's code in one transaction, already IN_REVIEW. The **Author is its proposer**
    (so today's independent-review rule keeps them from deciding on it), `origin` is `SPECULATED`, criticality is MEDIUM
    until an authority sets it, the source reference is `qivvera-speculation:<id>`, and no fact, quote or citation is
    made up for it. Text and severity come from the saved idea, never from the request. Answer `201 { obligationId,
    evaluationStatus }`.
  - `POST /api/evaluations/:id/speculations/:sid/dismiss` (Author, `{ reason }`, same length rule) records who and why.
    It creates nothing and tells nobody. Answer `{ ok: true }`.
  - Errors: `SPECULATION_NOT_PROPOSED` (409: already submitted, dismissed or dropped, so a double click gives one
    obligation), `EVALUATION_NOT_IN_REVIEW` (409), `SPECULATION_NOT_FOUND` (404), `FORBIDDEN` (403), `INVALID_FIELD` (400).
  - Policy Authority and Viewer can read the section but cannot act on it.
  - In the list a speculated obligation is hatched and marked "Speculated" (the screen-reader name says "speculated, no
    evidence"), with a "Speculated N" filter. Its detail shows the Critic's words and the Author's note **instead of a
    facts panel**, and the decision panel warns "No evidence supports this obligation. Accept it only if you are
    setting this rule on purpose, and say why." Decisions work exactly as for any obligation.
  - Notices: a submitted one tells the Policy Authorities it was "speculated by an agent with no evidence, and
    submitted by" the Author (`REVIEW_WAITING`). Its decision notices to the Author read "Your speculated obligation ...".
  - Speculated ideas that nobody submitted or dismissed do **not** block freezing. The set records how many were never triaged.
- **Frozen body version 2.** New sets have `kind: "qivvera.frozen-obligation-set/v2"`. Every obligation carries
  `speculation` (`null`, or the idea id, the Critic's reason, concern and checked text, the reasoning, what would
  confirm it and the Author's note, submitter and time), and the body carries `speculation: { untriaged }`, all inside the digest.
  A **v1** set is read and verified exactly as before, because the digest is recomputed from the stored body on every
  read. If a SPECULATED obligation has no saved idea behind it, freezing fails with `SET_INCONSISTENT` (409) instead of
  freezing a set that hides where an obligation came from. The frozen page marks the obligation "Speculated" and "No
  evidence" and says how many kept ideas were never triaged.
- **Obligation quality card** (spec `SPEC-obligation-quality.md`; a card on the review page between the summary and the freeze panel, and a snapshot on the
  frozen page). It answers "how much of this set rests on evidence, what was and was not covered, what is still open" with **counts and lists, never a score,
  a grade or a verdict colour**, and always says "Measured against what the agents found. It does not show that nothing was missed." What it does **not**
  claim: that nothing was missed (completeness), that an obligation is true or correct, or any measure of how likely an AI idea is to be right (a Critic's keep is
  an opinion; the card has no Critic score, because a model is not graded by another model).
  - **Where it comes from:** the read-only review (`GET /api/evaluations/:id/review`) gains `quality` and each obligation gains `strength`, `covers` and `modelConfidence`. No new route;
    the one schema change is the additive `schema-v9.sql` (below). `backend/server/evaluation/quality.mjs` is pure code (no database, no clock, no model); `quality-load.mjs` reads a few small sets of rows (facts,
    candidates, flags, the names each obligation points at, and the Writer's and Change Analyst's saved answers) beside what the review already read, so the card and the list cannot disagree. Everything is counted from **facts and their verified
    citations**, never from raw evidence or tool calls, so what only the Critic fetched cannot move a figure.
  - **Strength, rule `strength/v1`:** `STRONG` = a requirement or constraint fact cited from Jira, Xray, indexed text (`RAG_RESULT`) or a graph read found by the Policy
    Analyst; `WEAK` = only the pull request's own code, or only behaviour, risk, gap or conflict facts; `NONE` = nothing cited. A speculated or hand-made obligation is
    always `NONE`. Known limit: the Policy Analyst's graph tool reads the code graph and the policy graph, so a graph read is a proxy for "a policy said so" (recording the
    graph on the evidence row would be exact and needs a schema change).
  - **Measures:** evidence mix by origin (agents, speculated, by hand); requirements covered ("3 of 4", the uncovered ones listed; a rejected obligation still covers);
    what the checks caught (proposed, dropped, published, claims discarded for a missing quote, flags); review progress ("accepted of decided" shows agreement, not
    truth); the speculation funnel (`raised = droppedByCode + droppedByCritic + kept`, `kept = submitted + dismissed + untriaged`; "did not run" is never shown as
    "none raised"); change coverage ("named by an obligation", never "tested"; measured only when the Writer was shown the changed items, otherwise "Not recorded for this evaluation", never a zero nobody measured);
    and what is open. The Writer may label the Change Analyst's changed routes, functions and tables X1, X2 … and say which an obligation is about; code turns the labels into names and
    drops invented ones, and the backend checks each name again before storing it. The model's own confidence number is shown beside an agent-proposed obligation as "not evidence" and is never counted.
  - **Roles and rules:** every role that can read the review sees it. It is advice: it never blocks a freeze, and "Before you freeze" lists uncovered requirements,
    conflicts and questions beside the Freeze button without changing its rules.
  - **Freeze:** the card (rule `strength/v1`, time) and each obligation's `strength` are stored in the v2 body **inside the digest**. A frozen read shows that
    snapshot, never a recomputation; sets frozen before the card existed show "This set was frozen before the quality card existed." Tests: `quality.test.mjs`
    (pure), `evaluation-review-http.test.mjs`, `evaluation-freeze-http.test.mjs`, `quality-card.test.tsx`, and the native `review-browser.py`.
- **Code and tests.** Backend: `backend/server/evaluation/speculation.mjs` (the Author's submit and dismiss), the saves in
  `agents-store.mjs`, `speculation` in `review.mjs`, `freeze.mjs`; tests in `evaluation-speculation-http.test.mjs` and
  `evaluation-freeze-http.test.mjs`. The additive schema is `schema-v8.sql` (table `speculated_obligations`, the
  `SPECULATED` origin, the immutable columns) and `schema-v9.sql` (`covers` on candidates and obligations). Agents: `agents/qivvera_agents/speculation.py`. The native path is
  `backend/test/review-browser.py` (the stand-in agents save three kept ideas and one dropped one).

## Trying it locally

1. Start the stores: `docker compose --env-file .env.docker -f compose.dev.yml up -d` (see `docs/local-docker.md`).
2. Add `QIVVERA_OBLIGATION_WORKFLOW_ENABLED=true` to `.env.local`. `QIVVERA_CREDENTIAL_KEY` must already be set.
3. Migrate: `node --env-file=.env.local backend/scripts/migrate.mjs` (Node 22).
4. Start the app as usual, sign in with a **named account** (`npm run accounts:local -- list`), then open
   Applications → **+ Register application**.

Real GitHub, Jira, Xray and OpenRouter credentials are checked live. Nothing is saved unless every integration
sent passes (Xray may be left out).

## Not built yet

Verification, test execution and disposition (after the frozen set), the automation-repository graph, other
languages than TypeScript/JavaScript, customer-chosen vector stores and live push. See the capability map.
