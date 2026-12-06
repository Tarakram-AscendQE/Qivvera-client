# Todo: Change to Frozen Obligation Set

Plan: [plan.md](plan.md). One commit per task. Every check runs under Node 22.

## Phase 0: Foundation

- [x] **T0 Spec and plan committed**
  - Acceptance: `spec/obligation-workflow/*`, `docs/blueprint/PLAN.md` and `tasks/obligation-workflow/*` are committed
    on `feat/obligation-workflow`. No unrelated untracked file is staged.
  - Verify: `git show --stat HEAD`

- [x] **T1 Local Docker**
  - Acceptance:
    - `compose.dev.yml` runs `qivvera-pgvector` (127.0.0.1:5434) and `qivvera-neo4j-vendorpay` (127.0.0.1:7474/7687),
      with pinned images and passwords from git-ignored `.env.docker`.
    - The `qivvera` database is copied with the same row counts.
    - `.env.local` points there.
    - The unused `qivvera-postgres` container is removed. The old container is kept.
  - Verify: row counts match; `npm run migrate` reports platform and `vendorpay` current; Neo4j answers `RETURN 1`.
  - Files: `compose.dev.yml`, `docs/local-docker.md`

## Phase 1: Application registration

- [x] **T2 Evaluation add-on schema v1**
  - Acceptance:
    - The four tables are created by the add-on migration with its own ledger.
    - A tenant schema check fails while the add-on is missing.
    - The grants template exists and the permission audit passes.
  - Verify: new PostgreSQL test file plus `npm run check` (Node 22)
  - Files: `backend/server/evaluation/{migration.mjs,schema-v1.sql}`, `backend/server/tenancy/tenant-schema.mjs`,
    `backend/ops/evaluation-permissions.sql`, `test/evaluation-postgres.test.mjs`

- [x] **T3 Integration checks**
  - Acceptance:
    - Each kind is checked against its fixed host, with no redirects and a timeout.
    - A failure names the integration and the permission or field.
    - A secret never appears in errors.
  - Verify: `test/integrations.test.mjs` with fake fetch, including timeouts, 401/403/404, redirects, a bad Jira
    host and oversized input
  - Files: `backend/server/evaluation/integrations.mjs`, `test/integrations.test.mjs`

- [x] **T4 Integrations endpoints**
  - Acceptance:
    - Check saves nothing.
    - Save re-checks and saves everything in one transaction, encrypted, and grants the registrant Author.
    - GET returns status only.
    - Archived application → 409.
    - Another tenant's or application's data is invisible (404).
    - CSRF is required. The check endpoint is rate-limited.
  - Verify: `test/evaluation-http.test.mjs`
  - Files: `backend/api/endpoints/applications/{check-integrations,save-integrations,get-integrations}.ts`,
    `backend/api/routes.ts`, repository module

- [x] **T5 Roles CLI**
  - Acceptance:
    - `npm run accounts -- grant-app-role …` and `revoke-app-role` work.
    - Self-grant is refused.
    - The user's sessions end on any change.
  - Verify: tests

- [x] **T6 Registration UI**
  - Acceptance: matches prototype screen 1, keyboard and screen-reader friendly, and save stays disabled until every
    check passes.
  - Verify: `npm run build` plus a new browser suite

## Checkpoint A

- [x] `npm run check`, all PostgreSQL suites and `npm run test:browser` green (Node 22). Report.
  - 2026-12-05: 990 node tests, 217 frontend tests and 10/10 browser suites pass.
  - Recovery and adoption suites need PostgreSQL 17 client tools on PATH (see `docs/local-docker.md`).
  - `browser-workflow.py` failed once on a revision-history step, then passed 3/3 alone and in the next full run.
    It is intermittent and unrelated to these changes.

## Phase 2: Change capture

- [x] **T7** Schema v2 for change capture
- [x] **T8** Jira import: preview and confirm
- [x] **T9** Capture New Change UI

## Checkpoint B (gate run 2026-12-06)

- [x] Phase 2 committed: c675f5b (backend), 4d6545d (UI). The user said "continue with phases one by one".
- [x] Gates green: `npm run check` 1000/1000 node and 221/221 frontend tests; `npm run test:browser` 10/10 suites.

## Phase 3: PR evaluation (`pr-evaluation`)

- [x] **T10 Schema v3: evaluations, evaluation_steps, evaluation_events**
  - Acceptance:
    - `head_sha` is fixed by a check and an immutability trigger.
    - Request keys are unique per person.
    - Events are append-only.
    - Grants template updated; ledger `[1,2,3]`.
  - Verify: `test/evaluation-postgres.test.mjs`
- [x] **T11 Open PRs with status**
  - Acceptance:
    - `GET /api/applications/:id/pulls` lists open PRs from the development repo with its own token.
    - Each PR has a status for its current head: NEEDS_EVALUATION, IN_PROGRESS, OBLIGATIONS_FROZEN or NEW_COMMITS.
    - Check order as in capture.
  - Verify: HTTP tests with the fake GitHub
- [x] **T12 Evaluate, read, events and cancel**
  - Acceptance for `POST /api/changes/:id/evaluations`:
    - The change belongs to the application.
    - The PR is read live: it must be open, in the development repo, and still at `expectedHeadSha` (else 409 `PR_HEAD_CHANGED`).
    - The AGENTS consent is recorded with the OpenRouter model.
    - A revision for the SHA (`createRevision`'s `within` hook) and the evaluation (QUEUED) are created in one transaction.
    - Older running evaluations of the change become SUPERSEDED.
    - Same SHA already running → 409 `EVALUATION_IN_PROGRESS`.
    - At-most-once by `requestKey`.
  - Acceptance for the other routes: `GET /api/evaluations/:id`, `GET …/events?after=`, `POST …/cancel`.
  - Verify: HTTP tests, including the cross-tenant tests
- [x] **T13 PR list and progress screens**
  - Acceptance:
    - `#/applications/:id/pulls`: chips, plus an Evaluate panel with the change, the exact SHA and the AI consent.
    - `#/evaluations/:id`: steps and events polled every 2 s while not final, and Cancel.
  - Verify: component tests plus the browser journey

## Phase 4: indexing (`indexing`)

Q7 (may customer data go to external AI?) is still open: real embedding calls stay behind a default-off flag and a
recorded embedding consent; every test uses a deterministic fake embedder. Code and policy graphs are local parsing.

- [x] **T14 Test image with pgvector** (own commit, before any vector table): gate green on it 2026-12-06 (1006 node,
  225 frontend, 10/10 browser suites)
  - Acceptance: `scripts/postgres-container.mjs` uses `pgvector/pgvector:0.8.0-pg17` (the local image). The full gate
    (all node suites and all browser suites) passes on it.
  - Verify: `npm run check`, `npm run test:browser`
- [x] **T15 Schema v4: RAG collections, index runs and cursors; the read-only agent login** (P-29)
  - Acceptance:
    - `extensions.vector`; five `rag_*` tables (1536 dimensions, HNSW cosine), `index_cursors`, `index_runs`.
    - Row-level security limits agent reads to one application, by an identity agent SQL cannot change (tested
      first: `set_config` inside a query must not widen it).
    - Templates: the read-only agent login (SELECT on `rag_*` only) and the agents-service login.
    - Adversarial SQL tests: other schemas, `platform.*`, file and network functions, writes, multiple statements,
      `set_config`, timeouts.
  - Verify: `test/evaluation-postgres.test.mjs`, new `test/indexing-postgres.test.mjs`
- [x] **T16 Agents service skeleton** (`agents/`, Python 3.12)
  - Acceptance: FastAPI; service token compared in constant time, refused when unset (fails closed); tenant name
    checked against `platform.tenants` (READY) before any `search_path`; secrets only in request scope, never in
    `os.environ` or logs; fixed-host HTTP with no redirects, timeouts and size caps; pinned, hashed requirements;
    Dockerfile; `npm run test:agents` in the gate.
  - Verify: pytest
- [x] **T17 Code graph** (tree-sitter TS/JS → Neo4j base graph, overlay per evaluation) (P-30)
  - Acceptance: files, functions, classes, methods, routes, tables, imports and calls; overlay of changed files;
    a READ transaction refuses writes (proved on a disposable Neo4j); `LOAD CSV`, `dbms.*` and `apoc.*` refused.
  - Verify: pytest with a Neo4j test container
- [x] **T18 Policy graph** (policies repo YAML + `rules-snapshot.json` → Neo4j; rebuilt only when the commit moved)
- [x] **T19 RAG collections** (Jira stories, bugs, incidents; Xray tests; API operations from an optional
  `apiSpecPath` on the development integration, default branch only; incremental cursors; `index_runs`)
  - Acceptance: a missing `apiSpecPath` is a recorded skipped run (a gap), never a guessed path.
- [x] **T20 Jira/Xray MCP server** (read tools only; credentials added by code)
- [x] **T21 Backend → agents trigger and index status** (`POST /v1/applications/{id}/index`, service token;
  `GET /api/applications/:id/index-status`; a status panel on the application page)

## Phase 5: agents (`agent-workflow`)

Real model calls (OpenRouter) stay behind a default-off switch on the agents service until Q7 is answered; without it
a run ends FAILED `EXTERNAL_AI_DISABLED`, never stuck. Every test uses scripted fake models. AI quality is judged by
a person, never by CI.

- [x] **T22 Robustness first:** RUNNING index runs older than a threshold become FAILED `INDEX_INTERRUPTED`; event
  numbers are taken under the evaluation's row lock (backend and agents). Tests: a crash leaves no permanent BUSY;
  concurrent appends get distinct, gapless numbers.
- [x] **T23 Schema v5:** `tool_calls`, `evidence_items`, `facts`, `fact_citations`, `obligation_candidates`,
  `validation_flags`, `obligation_details`, `obligation_facts`. Append-only for the agents login; grants templates.
- [x] **T24 Agent tools:** one middleware enforces the tool allowlist (narrowed and refused at call time), the
  50-call cap and the evidence ledger (`[E#]` labels); `query_db` (pglast: one SELECT, `rag_*` only, scoped reader
  connection, always parameterized); `query_graph`; read-only PR checkout files; Jira/Xray through MCP; `get_pr_diff`.
  Tests prove the bound tools equal the allowlist and forbidden calls leave nothing behind.
- [x] **T25 Workflow runner:** fixed LangGraph steps (index → Change Analyst → six lenses in parallel → Obligation
  Writer → validate with exact-quote checks + Critic → publish), each attempt an `evaluation_steps` row, 2 retries,
  heartbeat, cancel/supersede checks between steps, resume from the last DONE step. The model client: fixed base
  URL, key in request scope only, no proxies or redirects; refuses to start with tracing variables set.
- [x] **T26 Backend side:** Evaluate starts the run; internal `POST /internal/evaluations/:id/publish` (service
  token, fails closed, served tenant, idempotent) turns valid candidates into DRAFT obligations through today's code;
  the evaluation page shows steps; cross-tenant negatives.

## Checkpoint D (2026-12-06)

- [x] Phase 5 committed (T22-T26) plus the stuck-state fix (32de9e0). Gate: 1023/1023 node, 231/231 frontend, 10/10
  browser suites, 87/87 agents. One earlier gate run had 8 intermittent failures in the older resolution suite
  (passes alone 3/3 and in every other gate); watch it.

## Phase 6: review (`authority-review`)

Built on today's obligation review (DRAFT → IN_REVIEW → ACCEPTED / REJECTED / CLARIFICATION_REQUIRED, independent
reviewer). Application roles (P-13) are checked on top of today's workspace roles (P-25).

- [x] **T27 Review API:** an evaluation's obligations with their details, facts, exact quotes, evidence and flags
  (any role); submit and withdraw (Author on the application); accept with the authority's criticality, reject and
  ask for clarification with a reason (Policy Authority on the application, never the proposer); add an obligation
  by hand (Author; origin MANUAL). The evaluation moves to IN_REVIEW at the first submission. Cross-tenant negatives.
- [x] **T28 Notifications:** schema v6 `notifications`; REVIEW_WAITING to the application's Policy Authorities when
  obligations are published or submitted, CLARIFICATION_ASKED to the proposer; list and mark read (own only).
- [x] **T29 Review screen:** `#/evaluations/:id/review`: each obligation with its evidence trail, actions by role,
  reasons required, results bound to the shown version; notifications page. Browser journey.

## Phase 7: frozen set (`frozen-set`)

- [x] **T30 Freeze:** schema v6 `frozen_obligation_sets` and `frozen_set_items`, never changed (trigger). A Policy
  Authority freezes when every obligation of the evaluation is ACCEPTED or REJECTED: canonical body (obligations,
  versions, decisions, head SHA, index versions, evidence digests) with its SHA-256; the evaluation becomes FROZEN.
- [x] **T31 Read and export:** `GET /api/frozen-sets/:id` (any role), JSON download with the digest verified on
  read; the frozen view page; the PR list shows Obligations frozen. Browser journey. SET_FROZEN notifications.

## Checkpoint E: all phases (2026-12-06)

- [x] Phases 6 and 7 committed (T27-T31), plus the guard on today's obligation routes (a9b135c).
- [x] Full gate on a80dfb8: 1028/1028 node, 235/235 frontend, 11/11 browser suites, 87/87 agents.
- [x] `npm run check:engineering` on a9b135c (disposable PostgreSQL): every stage passed, including the release
  check, the three demos, the browser suites, the agents service and the canonical public assets. The tree was not
  clean only because of the user's own untracked files and `.gitignore` edit.
- Not done here (separate gates, per AGENTS.md): pushing, hosted HTTPS/Vercel acceptance, real-AI quality judged by
  a person (needs Q7), recovery on hosted infrastructure, independent QE.
