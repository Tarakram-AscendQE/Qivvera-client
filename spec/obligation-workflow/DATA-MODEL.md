# Data model: Change to Frozen Obligation Set — V2

Status: **proposed, 2026-12-04. Awaiting approval.** No migration is written yet. This is the design that the
migrations will follow. Companion to [ARCHITECTURE.md](ARCHITECTURE.md).

## Where everything lives

| Store | Name | What goes there |
|---|---|---|
| PostgreSQL 17 | The one application database (the dev script names it `qivvera`; the local copy taken from Neon may keep Neon's name, to confirm). One schema per tenant, `tenant_<name>` (e.g. `tenant_vendorpay`), plus the shared `platform` schema (P-07) | Every table below: applications, changes, evaluations and their whole flow, RAG collections (pgvector), obligations, reviews, frozen sets |
| Neo4j | **One Community instance (container) per tenant** (P-17), default database `neo4j` in each | That tenant's code graph and policy graph. Every node carries `applicationId`. |

Future-proofing, as the user asked:
- **Other vector DBs:** customers will later choose their own vector DB, so the agents reach the RAG collections only
  through a store binding (`store_bindings`, below) and an adapter. pgvector in the tenant schema is the first adapter.
- **Neo4j per tenant (Enterprise):** the same binding names the Neo4j database. Moving a tenant to its own database
  changes its binding, not the code.

**How the tables are added (implementation rules):**
- **Add-on migrations, not `backend/migrations/`.** Verifier digests include the paths under `backend/migrations/`,
  so new files there would change published verifier identity. The tables come in an add-on with its own ledger, as
  PR assurance does: `backend/server/evaluation/migration.mjs`, `evaluation_migrations`, `schema-v<N>.sql`. They
  are wired into `backend/server/tenancy/tenant-schema.mjs`. Released versions never change.
- **Column conventions follow the codebase.** Timestamps are ISO-8601 `TEXT`. JSON that is hashed or compared is
  `TEXT` with a digest. The `TIMESTAMPTZ`/`JSONB` types below show meaning, not the final DDL.
- **pgvector.** `CREATE EXTENSION vector` needs a superuser (`rds_superuser` on RDS), so it is a one-time operator
  step per database, into a shared `extensions` schema. Tenant migrations, which run on a narrower login, only use it.
- **Grants.** A review template beside the add-on, `backend/server/evaluation/permissions.sql`, as for PR
  assurance. The schema-9 permission audit (`backend/ops/*`) covers schema-9 tables only.
  `test/evaluation-postgres.test.mjs` applies the template and checks every privilege.

## 1. Registration

```sql
-- One row per integration of an application. Secrets are AES-256-GCM ciphertext (existing credentials.mjs),
-- authenticated data = application id + kind. config never holds a secret.
CREATE TABLE application_integrations (
  application_id    TEXT NOT NULL REFERENCES applications(id),
  kind              TEXT NOT NULL CHECK (kind IN ('GITHUB_DEVELOPMENT','GITHUB_POLICIES','GITHUB_AUTOMATION',
                                                  'JIRA','XRAY','OPENROUTER')),
  config            JSONB NOT NULL,          -- repo owner/name/id, Jira site + project keys + field mapping,
                                             -- path→component globs, OpenAPI path, OpenRouter model
  secret_ciphertext TEXT NOT NULL,           -- PAT, Jira API token, Xray client secret, OpenRouter key
  key_id            TEXT NOT NULL,           -- fingerprint of the encryption key
  status            TEXT NOT NULL CHECK (status IN ('OK','FAILED','KEY_CHANGED')),
  check_result      JSONB NOT NULL,          -- what was checked, which permission failed
  checked_at        TIMESTAMPTZ NOT NULL,
  updated_by        TEXT NOT NULL,
  updated_at        TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (application_id, kind)
);

-- P-13: Qivvera roles are per application.
CREATE TABLE application_roles (
  application_id TEXT NOT NULL REFERENCES applications(id),
  user_id        TEXT NOT NULL REFERENCES workspace_users(id),
  role           TEXT NOT NULL CHECK (role IN ('AUTHOR','POLICY_AUTHORITY','VIEWER')),
  granted_by     TEXT NOT NULL,
  granted_at     TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (application_id, user_id, role)
);

-- Recorded consent to send customer text to an external model, before any such call.
-- EMBEDDING: given at registration, before the first index. AGENTS: given at each Evaluate (also on evaluations).
CREATE TABLE ai_processing_consents (
  id             TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES applications(id),
  purpose        TEXT NOT NULL CHECK (purpose IN ('EMBEDDING','AGENTS')),
  provider       TEXT NOT NULL,             -- 'openai', 'openrouter'
  model          TEXT NOT NULL,
  confirmed_by   TEXT NOT NULL,
  confirmed_at   TIMESTAMPTZ NOT NULL,
  withdrawn_at   TIMESTAMPTZ                -- indexing stops once withdrawn
);

-- Which vector store and graph store the agents use. Today: one TENANT row each,
-- VECTOR → 'pgvector' (this tenant schema), GRAPH → 'neo4j' (this tenant's own instance: bolt address in config,
-- password in secret_ciphertext).
-- Later: an APPLICATION row for a customer's own vector DB, or a per-tenant Neo4j database.
CREATE TABLE store_bindings (
  id                TEXT PRIMARY KEY,
  scope             TEXT NOT NULL CHECK (scope IN ('TENANT','APPLICATION')),
  application_id    TEXT REFERENCES applications(id),
  kind              TEXT NOT NULL CHECK (kind IN ('VECTOR','GRAPH')),
  provider          TEXT NOT NULL,           -- 'pgvector', 'neo4j'; later 'qdrant', 'pinecone', ...
  config            JSONB NOT NULL,          -- e.g. {"database":"neo4j"}; no secrets
  secret_ciphertext TEXT,                    -- only for a customer-supplied store
  created_at        TIMESTAMPTZ NOT NULL,
  CHECK ((scope = 'TENANT') = (application_id IS NULL)),
  UNIQUE (scope, application_id, kind)
);
```

## 2. Change capture

```sql
CREATE TABLE change_details (             -- additive; `changes` stays as it is
  change_id           TEXT PRIMARY KEY REFERENCES changes(id),
  change_type         TEXT NOT NULL CHECK (change_type IN ('FEATURE','BUG_FIX','SECURITY','REFACTOR','CONFIGURATION','OTHER')),
  components          TEXT[] NOT NULL DEFAULT '{}',
  acceptance_criteria TEXT[] NOT NULL DEFAULT '{}',
  linked_issue_keys   TEXT[] NOT NULL DEFAULT '{}',
  origin              TEXT NOT NULL CHECK (origin IN ('FORM','JIRA'))
);

CREATE TABLE jira_import_previews (       -- actor-bound, short-lived (Increment 5 rule)
  id             TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES applications(id),
  actor          TEXT NOT NULL,
  issue_key      TEXT NOT NULL,
  snapshot       JSONB NOT NULL,
  snapshot_digest TEXT NOT NULL,
  expires_at     TIMESTAMPTZ NOT NULL
);

CREATE TABLE change_jira_imports (        -- what the change was created from, kept for ever
  change_id       TEXT PRIMARY KEY REFERENCES changes(id),
  issue_key       TEXT NOT NULL,
  issue_updated   TIMESTAMPTZ NOT NULL,
  snapshot        JSONB NOT NULL,
  snapshot_digest TEXT NOT NULL,
  imported_by     TEXT NOT NULL,
  imported_at     TIMESTAMPTZ NOT NULL
);
```

## 3. Indexing (RAG collections, cursors, runs)

One table per collection (user decision). One row per item: an API operation, a Jira issue, an Xray test. Long text
is cut to a fixed budget before embedding. Embeddings: OpenAI `text-embedding-3-small`, 1536 dimensions (to confirm);
the model name is stored on each row, so a model change is detected and re-indexed.

```sql
CREATE TABLE rag_api_endpoints (
  id              TEXT PRIMARY KEY,
  application_id  TEXT NOT NULL REFERENCES applications(id),
  spec_path       TEXT NOT NULL,              -- e.g. openapi.yaml in the development repo
  spec_blob_sha   TEXT NOT NULL,              -- version of the spec file it came from
  commit_sha      TEXT NOT NULL,              -- DEFAULT-BRANCH commit only; PR versions are never indexed
  method          TEXT NOT NULL,
  path            TEXT NOT NULL,
  operation_id    TEXT,
  summary         TEXT NOT NULL,
  content         TEXT NOT NULL,              -- parameters, request/response schemas, auth, errors (as text)
  content_digest  TEXT NOT NULL,
  embedding       extensions.vector(1536) NOT NULL,
  embedding_model TEXT NOT NULL,
  indexed_at      TIMESTAMPTZ NOT NULL,
  UNIQUE (application_id, method, path)
);

CREATE TABLE rag_jira_stories (
  id                  TEXT PRIMARY KEY,
  application_id      TEXT NOT NULL REFERENCES applications(id),
  issue_key           TEXT NOT NULL,
  issue_updated       TIMESTAMPTZ NOT NULL,   -- the item's version
  summary             TEXT NOT NULL,
  status              TEXT NOT NULL,
  components          TEXT[] NOT NULL DEFAULT '{}',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  linked_keys         TEXT[] NOT NULL DEFAULT '{}',
  content             TEXT NOT NULL,
  content_digest      TEXT NOT NULL,
  embedding           extensions.vector(1536) NOT NULL,
  embedding_model     TEXT NOT NULL,
  indexed_at          TIMESTAMPTZ NOT NULL,
  UNIQUE (application_id, issue_key)
);

-- rag_jira_bugs: same columns as stories, minus acceptance_criteria, plus
--   severity TEXT, root_cause TEXT, resolution TEXT, resolved_at TIMESTAMPTZ
-- rag_jira_incidents: same columns as stories, minus acceptance_criteria, plus
--   impact TEXT, rca TEXT, preventive_actions TEXT, occurred_at TIMESTAMPTZ
-- rag_xray_tests: test_key, test_type, steps TEXT, linked_issue_keys TEXT[], last_run_status TEXT,
--   last_run_at TIMESTAMPTZ, plus content/digest/embedding/model/indexed_at
-- Every rag_* table: HNSW index on embedding (cosine), btree on (application_id, <key>), and row-level security:
--   USING (application_id = (SELECT application_id FROM rag_scopes WHERE pid = pg_backend_pid())) (P-29).
--   rag_scopes (pid, application_id, evaluation_id, set_at) is written only by the backend's runtime role (P-32), for
--   the reader connection it is about to use and for its own. Not a setting: agent SQL could change that with set_config.
-- Timestamps are ISO TEXT and JSON is TEXT checked by jsonb_typeof, as in the rest of the add-on (schema-v4.sql).
-- Agent-written SQL runs on the tenant's read-only login (SELECT on rag_* only), in a read-only transaction.

-- Where each source was last indexed, so every Evaluate re-indexes only what changed.
CREATE TABLE index_cursors (
  application_id TEXT NOT NULL REFERENCES applications(id),
  target         TEXT NOT NULL CHECK (target IN ('CODE_GRAPH','POLICY_GRAPH','API_DOCS','JIRA','XRAY')),
  cursor         JSONB NOT NULL,              -- {"baseSha":…} · {"policiesCommit":…} · {"specBlobSha":…}
                                              -- · {"jiraUpdatedSince":…} · {"xrayUpdatedSince":…}
  updated_at     TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (application_id, target)
);

-- Every indexing pass, full (registration) or incremental (each Evaluate).
CREATE TABLE index_runs (
  id             TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES applications(id),
  evaluation_id  TEXT REFERENCES evaluations(id),    -- NULL for registration / manual
  trigger        TEXT NOT NULL CHECK (trigger IN ('REGISTRATION','EVALUATE','MANUAL')),
  target         TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('RUNNING','DONE','FAILED')),
  from_version   TEXT,                         -- cursor before
  to_version     TEXT,                         -- cursor after
  items_added    INTEGER NOT NULL DEFAULT 0,
  items_updated  INTEGER NOT NULL DEFAULT 0,
  items_removed  INTEGER NOT NULL DEFAULT 0,
  failure_code   TEXT,
  started_at     TIMESTAMPTZ NOT NULL,
  finished_at    TIMESTAMPTZ
);
```

## 4. Evaluation: the whole flow, saved step by step

Every PR evaluation keeps its full history: what it asked for, each step, each tool call, every piece of evidence an
agent saw, every fact, every candidate obligation and every check. Nothing is deleted or overwritten.

```sql
CREATE TABLE evaluations (
  id               TEXT PRIMARY KEY,
  application_id   TEXT NOT NULL REFERENCES applications(id),
  change_id        TEXT NOT NULL REFERENCES changes(id),
  revision_id      TEXT NOT NULL REFERENCES change_revisions(id),   -- source_revision = head_sha
  repository_id    BIGINT NOT NULL,
  pull_number      INTEGER NOT NULL,
  pr_title         TEXT NOT NULL,
  pr_url           TEXT NOT NULL,
  head_sha         TEXT NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),  -- never updated
  base_sha         TEXT NOT NULL CHECK (base_sha ~ '^[0-9a-f]{40}$'),
  status           TEXT NOT NULL CHECK (status IN ('QUEUED','INDEXING','ANALYSING','AWAITING_REVIEW','IN_REVIEW',
                                                   'FROZEN','FAILED','INTERRUPTED','CANCELLED','SUPERSEDED')),
  llm_model        TEXT NOT NULL,             -- OpenRouter model shown to and confirmed by the author
  embedding_model  TEXT NOT NULL,             -- embedding model shown and confirmed at the same time
  ai_confirmed_by  TEXT NOT NULL,
  ai_confirmed_at  TIMESTAMPTZ NOT NULL,
  tokens_used      INTEGER NOT NULL DEFAULT 0,  -- recorded; no budget for now (P-24)
  heartbeat_at     TIMESTAMPTZ,               -- agents service updates it; stale → INTERRUPTED
  requested_by     TEXT NOT NULL,
  request_key      TEXT NOT NULL,
  failure_code     TEXT,
  created_at       TIMESTAMPTZ NOT NULL,
  finished_at      TIMESTAMPTZ,
  superseded_by    TEXT REFERENCES evaluations(id),
  UNIQUE (requested_by, request_key)
);

-- One row per step attempt. Resume continues from the last DONE step.
CREATE TABLE evaluation_steps (
  evaluation_id TEXT NOT NULL REFERENCES evaluations(id),
  step_key      TEXT NOT NULL,     -- 'index.code_graph', 'index.jira', …, 'agent.change_analysis',
                                   -- 'agent.policy_analyst', …, 'agent.obligation_writer', 'validate', 'publish'
  attempt       INTEGER NOT NULL DEFAULT 1,
  status        TEXT NOT NULL CHECK (status IN ('QUEUED','RUNNING','DONE','FAILED','SKIPPED')),
  output        JSONB,             -- the step's result (e.g. change analysis), so a resume needs no re-run
  tokens_in     INTEGER NOT NULL DEFAULT 0,
  tokens_out    INTEGER NOT NULL DEFAULT 0,
  tool_calls    INTEGER NOT NULL DEFAULT 0,
  failure_code  TEXT,
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ,
  PRIMARY KEY (evaluation_id, step_key, attempt)
);

-- Progress timeline shown on the evaluation page (polled every 2 s). Append-only.
CREATE TABLE evaluation_events (
  evaluation_id TEXT NOT NULL REFERENCES evaluations(id),
  seq           BIGINT NOT NULL,
  step_key      TEXT,
  kind          TEXT NOT NULL,     -- STEP_STARTED, STEP_DONE, TOOL_CALLED, WARNING, FAILED, …
  message       TEXT NOT NULL,
  data          JSONB,
  at            TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (evaluation_id, seq)
);

-- Every tool call an agent made, with what it asked and what came back.
CREATE TABLE tool_calls (
  id            TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL REFERENCES evaluations(id),
  step_key      TEXT NOT NULL,
  tool          TEXT NOT NULL,     -- 'query_db', 'query_graph', 'read_file', 'grep', 'jira.get_issue', …
  args          JSONB NOT NULL,    -- what the model sent, e.g. the SQL or Cypher it wrote (never credentials)
  status        TEXT NOT NULL CHECK (status IN ('OK','ERROR','LIMIT')),
  evidence_ids  TEXT[] NOT NULL DEFAULT '{}',
  duration_ms   INTEGER NOT NULL,
  at            TIMESTAMPTZ NOT NULL
);

-- The evidence ledger: every item any tool returned, with its exact version and the text the agent saw.
-- Because the text is copied here, later re-indexing never breaks an old evaluation's traceability.
CREATE TABLE evidence_items (
  id             TEXT PRIMARY KEY,
  evaluation_id  TEXT NOT NULL REFERENCES evaluations(id),
  kind           TEXT NOT NULL CHECK (kind IN ('PR_DIFF','CODE_SYMBOL','CODE_RELATION','POLICY','POLICY_RULE',
                                               'JIRA_STORY','JIRA_BUG','JIRA_INCIDENT','XRAY_TEST','XRAY_RUN',
                                               'API_ENDPOINT')),
  external_ref   TEXT NOT NULL,    -- 'src/payments/router.ts#resolveAccount@8e7c4b1', 'VP-184', 'APR-1', 'POST /x'
  source_version TEXT NOT NULL,    -- commit SHA, Jira updated time, policy commit, spec blob SHA
  url            TEXT,
  title          TEXT NOT NULL,
  content        TEXT NOT NULL,    -- bounded
  content_digest TEXT NOT NULL,
  first_seen_at  TIMESTAMPTZ NOT NULL,
  UNIQUE (evaluation_id, kind, external_ref, source_version)
);

CREATE TABLE facts (
  id            TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL REFERENCES evaluations(id),
  step_key      TEXT NOT NULL,     -- which lens
  statement     TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('REQUIREMENT','CONSTRAINT','RISK','BEHAVIOUR','COVERAGE_GAP','CONFLICT')),
  confidence    NUMERIC(3,2) NOT NULL,     -- suggestion only
  created_at    TIMESTAMPTZ NOT NULL
);

-- A fact exists only if each quote is found exactly in the cited evidence item (checked by code).
CREATE TABLE fact_citations (
  fact_id          TEXT NOT NULL REFERENCES facts(id),
  evidence_item_id TEXT NOT NULL REFERENCES evidence_items(id),
  quote            TEXT NOT NULL,
  PRIMARY KEY (fact_id, evidence_item_id, quote)
);

-- What the agents propose. The backend turns valid candidates into DRAFT obligations ('publish' step),
-- reusing today's obligation code, so review rules stay in one place.
CREATE TABLE obligation_candidates (
  id                  TEXT PRIMARY KEY,
  evaluation_id       TEXT NOT NULL REFERENCES evaluations(id),
  title               TEXT NOT NULL,
  statement           TEXT NOT NULL,
  category            TEXT NOT NULL,
  suggested_severity  TEXT NOT NULL,   -- suggestion; the authority sets the real one
  verification_intent TEXT NOT NULL,
  acceptance_criteria TEXT[] NOT NULL,
  affected_components TEXT[] NOT NULL DEFAULT '{}',
  affected_apis       TEXT[] NOT NULL DEFAULT '{}',
  fact_ids            TEXT[] NOT NULL,  -- at least one, each must exist
  confidence          NUMERIC(3,2) NOT NULL,
  covers              TEXT[] NOT NULL DEFAULT '{}',   -- schema v9: names of changed items it is about; each checked against the Change Analyst's answer; fixed once saved
  status              TEXT NOT NULL CHECK (status IN ('PROPOSED','DROPPED','PUBLISHED')),
  drop_reason         TEXT,
  obligation_id       TEXT REFERENCES obligations(id),   -- set when published
  created_at          TIMESTAMPTZ NOT NULL
);

-- What validation found: duplicates, vague or non-atomic wording, uncovered facts, conflicts, questions,
-- citations dropped because the quote was not in the source.
CREATE TABLE validation_flags (
  id            TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL REFERENCES evaluations(id),
  candidate_id  TEXT REFERENCES obligation_candidates(id),
  fact_id       TEXT REFERENCES facts(id),
  kind          TEXT NOT NULL CHECK (kind IN ('DUPLICATE','VAGUE','NOT_ATOMIC','UNCOVERED_FACT','CONFLICT',
                                              'QUESTION','DROPPED_CITATION')),
  detail        TEXT NOT NULL,
  raised_by     TEXT NOT NULL CHECK (raised_by IN ('CODE','CRITIC'))
);
```

As built (schema v5, `backend/server/evaluation/schema-v5.sql`): one evidence item per distinct tool result, with a
per-evaluation label (`E1`, `E2` …) that the agent sees, and kinds `PR_DIFF`, `CODE_FILE`, `CODE_SEARCH`,
`GRAPH_RESULT`, `RAG_RESULT`, `JIRA_ISSUE`, `JIRA_SEARCH`, `XRAY_TEST`. Tool calls carry their step attempt and number
(at most 50, the 51st is recorded as LIMIT). Candidates are fixed once written and final once DROPPED (with a
reason) or PUBLISHED (with their obligation), enforced by a trigger. Timestamps are ISO TEXT as elsewhere.

## 5. Obligations, review and the frozen set

Today's `obligations`, `obligation_workflow` (DRAFT → IN_REVIEW → ACCEPTED / REJECTED / CLARIFICATION_REQUIRED) and
`obligation_history` stay as they are. Additions:

```sql
CREATE TABLE obligation_details (
  obligation_id       TEXT PRIMARY KEY REFERENCES obligations(id),
  evaluation_id       TEXT NOT NULL REFERENCES evaluations(id),
  title               TEXT NOT NULL,
  category            TEXT NOT NULL,
  suggested_severity  TEXT,                  -- from the agents; obligations.criticality is the authority's
  verification_intent TEXT NOT NULL,
  acceptance_criteria TEXT[] NOT NULL,
  affected_components TEXT[] NOT NULL DEFAULT '{}',
  affected_apis       TEXT[] NOT NULL DEFAULT '{}',
  origin              TEXT NOT NULL CHECK (origin IN ('GENERATED','MANUAL')),
  candidate_id        TEXT REFERENCES obligation_candidates(id),
  covers              TEXT[] NOT NULL DEFAULT '{}'   -- schema v9: copied from the candidate at publish; a hand-made obligation names nothing
);

CREATE TABLE obligation_facts (            -- evidence per obligation version
  obligation_id      TEXT NOT NULL REFERENCES obligations(id),
  obligation_version INTEGER NOT NULL,
  fact_id            TEXT NOT NULL REFERENCES facts(id),
  PRIMARY KEY (obligation_id, obligation_version, fact_id)
);

CREATE TABLE frozen_obligation_sets (
  id               TEXT PRIMARY KEY,
  evaluation_id    TEXT NOT NULL REFERENCES evaluations(id),
  version          INTEGER NOT NULL,
  change_id        TEXT NOT NULL REFERENCES changes(id),
  revision_id      TEXT NOT NULL REFERENCES change_revisions(id),
  head_sha         TEXT NOT NULL,
  index_versions   JSONB NOT NULL,    -- code graph base SHA, policies commit, API spec blob, Jira/Xray cursors
  body             JSONB NOT NULL,    -- canonical: obligations + versions + decisions + evidence ids
  digest           TEXT NOT NULL,     -- SHA-256 of body
  approved_by      TEXT NOT NULL,
  rationale        TEXT NOT NULL,
  approved_at      TIMESTAMPTZ NOT NULL,
  UNIQUE (evaluation_id, version)
);

CREATE TABLE frozen_set_items (
  set_id             TEXT NOT NULL REFERENCES frozen_obligation_sets(id),
  obligation_id      TEXT NOT NULL REFERENCES obligations(id),
  obligation_version INTEGER NOT NULL,
  decision           TEXT NOT NULL CHECK (decision IN ('ACCEPTED','REJECTED')),
  decided_by         TEXT NOT NULL,
  decided_at         TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (set_id, obligation_id)
);

CREATE TABLE notifications (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES workspace_users(id),
  application_id TEXT NOT NULL REFERENCES applications(id),
  kind           TEXT NOT NULL,   -- REVIEW_WAITING, CLARIFICATION_ASKED, CLARIFICATION_ANSWERED, SET_FROZEN
  ref            TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL,
  read_at        TIMESTAMPTZ
);
```

Frozen sets, evidence items, facts, tool calls and events are never updated or deleted through the API.

**Frozen body versions.** `body.kind` names the shape, and the stored `digest` is always the SHA-256 of the stored body's canonical JSON, whatever its kind, so a
set is read and verified the same way for every version. A set is never rewritten: an older kind stays as it was written.

| `kind` | Written by | Obligation items carry | Top-level extras |
|---|---|---|---|
| `qivvera.frozen-obligation-set/v1` | builds before agent-speculated obligations | `origin` (`GENERATED` or `MANUAL`), facts with the digests of the evidence they quote, decision, decider | none |
| `qivvera.frozen-obligation-set/v2` | this module (addendum V2.1) | all of v1, plus `speculation` (below) and, from the quality card on, `strength` (`STRONG`, `WEAK` or `NONE`) | `speculation: { untriaged: <count> }`, and from the quality card on `quality` (below) |

`speculation` on an obligation item is `null` unless `origin` is `SPECULATED`. For a speculated one it is read, at freeze, from the idea's immutable row in
`speculated_obligations`: `{ ideaId, criticReason, criticConcern, criticChecked, reasoning, toConfirm, note, submittedBy, submittedAt }`. It is text only: such an
obligation has no facts, and nothing here is evidence, a source or a quote. The reasoning is the Speculator's, the Critic fields are the Critic's, and `note` is the
Author's. Freezing is refused (`409 SET_INCONSISTENT`) when an obligation is marked `SPECULATED` but no recorded idea is behind it: the set would claim a basis nobody
recorded. `speculation.untriaged` counts the ideas the Critic kept (`PROPOSED`) that no Author submitted or dismissed before the freeze: they stay `PROPOSED`
forever, are never in the set, and never block the freeze. The obligation quality module adds its card to the v2 body as `quality` (set at freeze, inside the digest;
sets without it were frozen before the card existed).

`quality` is the card exactly as the Authority could see it at the freeze, computed inside the freezing transaction by `quality.mjs`: `{ rule: "strength/v1", computedAt (= approvedAt),
evidence {STRONG|WEAK|NONE: {AGENT, SPECULATED, MANUAL}}, changeItems {state NOT_RECORDED | RECORDED...}, requirements {covered, total, uncovered[]}, validation, review, speculation, open[] }`.
`strength` on an obligation item comes from the same rule (a speculated or hand-made obligation is always `NONE`). A frozen read shows these stored values and never recomputes them;
changing either changes the digest. Counts come from facts and their verified citations only. `changeItems` is `RECORDED` (`named`, `total`, `unnamed[{kind,name}]`) only when the Writer's finished step says it was shown the changed items
(`changeItemsShown` in its saved output) and that count equals what the Change Analyst's finished step lists now; an evaluation from before schema v9, a run with nothing to show,
or records that disagree are `NOT_RECORDED`, never a zero nobody measured. "Named" means a name the Writer pointed at that exists in the Change Analyst's answer (routes, then
functions, then tables, each list de-duplicated, names of text up to 300 characters): it is not "verified" or "tested". A rejected obligation that names an item still counts, as it does
for requirements (a decision, not a gap).

Schema v9 (`schema-v9.sql`, additive; earlier files unchanged) adds `covers TEXT[] NOT NULL DEFAULT '{}'` (at most 30 names) to `obligation_candidates` and `obligation_details`, and
re-creates `obligation_candidate_keep()` so a saved candidate's list is as fixed as the rest of its content. No grant changes: both tables already allow only insert (and the
candidate's three status columns to update). The candidates route accepts an optional `covers`; the backend keeps only names listed by the latest attempt of `agent.change_analyst`
when that attempt is DONE, and answers `coversDropped: n` (only when n > 0) for the rest. A name the model made up never reaches a table.

## 6. Neo4j graphs

**One Neo4j Community instance per tenant** (P-17). Agents write their own Cypher, and the instance boundary is what
keeps tenants apart. Every node has `applicationId` and `graph`, and `query_graph` drops records of other
applications. Only indexing writes. Agent queries run in READ transactions, and a test must prove the server rejects
a write there.

**Code graph** (development repository, TypeScript/JavaScript):

| Node | Key properties |
|---|---|
| `File` | `path`, `language`, `blobSha` |
| `Function`, `Class`, `Method` | `name`, `qualifiedName`, `path`, `startLine`, `endLine`, `signature`, `exported` |
| `Route` | `method`, `path` (from Express/Fastify registrations, OpenAPI annotations) |
| `Table` | `name` (from SQL strings and common ORMs) |
| `Module` | external package name |

Relationships: `(File)-[:DEFINES]->(Function|Class)`, `(Class)-[:HAS]->(Method)`, `(Function)-[:CALLS]->(Function)`,
`(File)-[:IMPORTS]->(File|Module)`, `(Route)-[:HANDLED_BY]->(Function)`, `(Function)-[:READS|WRITES]->(Table)`.

`graph` is `base:<sha>` for the application's base graph (default branch), or `overlay:<evaluationId>` for the
files a PR changed. A query uses overlay nodes for changed files and base nodes for everything else. Deleted files
are listed on an `(:Overlay {evaluationId, baseSha, headSha, removedPaths})` node. When the base is rebuilt, the
old base is removed once no unfrozen evaluation uses it (frozen ones keep their evidence in PostgreSQL).

**Policy graph** (policies repository, YAML; plus `rules-snapshot.json`):

| Node | Key properties |
|---|---|
| `Policy` | `policyId`, `title`, `severity`, `text`, `file`, `blobSha`, `commitSha` |
| `Rule` | `ruleId`, `appliesWhen` (from `rules-snapshot.json`) |
| `Component`, `Api`, `DataClass`, `Risk` | `name` / `method` + `path` |

Relationships: `(Policy)-[:APPLIES_TO]->(Component|Api|DataClass|Risk)`, `(Rule)-[:FROM_POLICY]->(Policy)`.

As built (T18, `agents/qivvera_agents/policygraph.py`), graph `policies`, one commit per application:
- `Policy` from `policies/**/*.yaml|yml` documents with a string `id` and `title`: `policyId`, `title`, `version`,
  `authority`, `owner`, `severity`, `text` (the `rule`), `exceptionsAllowed`, `file`, `blobSha`, `commitSha`, and
  `appliesTo` kept as JSON text.
- `(Policy)-[:REQUIRES]->(Obligation {obligationId, statement, verifier, check})` from the policy's `obligations`.
- `(Policy)-[:APPLIES_TO]->(Component|Api|DataClass|Risk {name})` from `appliesTo.components|apis|dataClasses|risks`.
- From `.qivvera/rules-snapshot.json`: `(Profile)-[:HAS_RULE]->(Rule {ruleId, appliesWhen, result})` and
  `(Profile)-[:SELECTS]->(Policy)`. The snapshot's rules are the profile's disposition rules, not per policy, so
  there is no `FROM_POLICY` edge.
- A `PolicyGraph {commitSha, policies}` marker. YAML aliases and files over 256 KB are refused and reported.

The policy graph always reflects one policies commit per application. Re-indexing replaces it when the commit changes.
The evidence ledger keeps the exact policy text each evaluation used.

## Tables touched by each program

| Table group | Backend (Express) | Agents service (Python), through the backend's internal routes (P-32) |
|---|---|---|
| Registration, roles, store bindings, change capture | read + write | read (config only, never secrets) |
| `rag_*`, `index_cursors`, `index_runs` | read (status) | read + write |
| `evaluations` | create, cancel, status | update status, heartbeat, tokens |
| `evaluation_steps`, `evaluation_events`, `tool_calls`, `evidence_items`, `facts`, `fact_citations`, `obligation_candidates`, `validation_flags` | read | insert only (append) |
| `obligations`, `obligation_*`, `frozen_*`, `notifications` | read + write | none |
| Agent-written SQL (`query_db`) | — | tenant's read-only login: SELECT on `rag_*` only, row-level security by application |

Secrets are decrypted only by the backend and passed to the agents service for one run (never the read-only login's
password). The agents service has no encryption key and no database login (P-32): what the right-hand column lists, the
backend does for it with its runtime role (`backend/server/evaluation/permissions.sql`), and the existing permission
audit must pass with it.
