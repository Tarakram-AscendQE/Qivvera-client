-- Obligation-workflow add-on, version 4: indexing (spec/obligation-workflow/DATA-MODEL.md §3).
-- RAG collections (pgvector, one table per collection), where each source was last indexed (index_cursors), every
-- indexing pass (index_runs), and the read scope that limits agent-written SQL to one application (P-29).
-- Conventions as before: ISO-8601 TEXT timestamps, JSON as TEXT checked by jsonb_typeof.

-- pgvector lives in its own schema, never in a tenant schema. Creating it needs a privileged role (it is not a
-- trusted extension); an existing install in another schema is refused rather than silently used.
CREATE SCHEMA IF NOT EXISTS extensions;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector' AND n.nspname <> 'extensions') THEN
    RAISE EXCEPTION 'VECTOR_EXTENSION_IN_WRONG_SCHEMA: pgvector must be installed in schema extensions';
  END IF;
END $$;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;

-- P-29: which application a database connection may read. Keyed by the connection's own server process id, which
-- agent-written SQL cannot change. Only the agents service's login writes it (grants template); the read-only
-- login can read it (its policy subquery runs with its privileges) but never write it.
CREATE TABLE IF NOT EXISTS rag_scopes (
  pid            INTEGER PRIMARY KEY CHECK (pid > 0),
  application_id TEXT NOT NULL REFERENCES applications(id),
  evaluation_id  TEXT,
  set_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rag_api_endpoints (
  id              TEXT PRIMARY KEY,
  application_id  TEXT NOT NULL REFERENCES applications(id),
  spec_path       TEXT NOT NULL CHECK (char_length(spec_path) BETWEEN 1 AND 500),
  spec_blob_sha   TEXT NOT NULL CHECK (spec_blob_sha ~ '^[0-9a-f]{40}$'),
  commit_sha      TEXT NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  method          TEXT NOT NULL CHECK (method IN ('GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS','TRACE')),
  path            TEXT NOT NULL CHECK (char_length(path) BETWEEN 1 AND 2000),
  operation_id    TEXT CHECK (operation_id IS NULL OR char_length(operation_id) <= 300),
  summary         TEXT NOT NULL CHECK (char_length(summary) <= 2000),
  content         TEXT NOT NULL CHECK (char_length(content) <= 20000),
  content_digest  TEXT NOT NULL CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  embedding       extensions.vector(1536) NOT NULL,
  embedding_model TEXT NOT NULL,
  indexed_at      TEXT NOT NULL,
  UNIQUE (application_id, method, path)
);

CREATE TABLE IF NOT EXISTS rag_jira_stories (
  id                  TEXT PRIMARY KEY,
  application_id      TEXT NOT NULL REFERENCES applications(id),
  issue_key           TEXT NOT NULL CHECK (issue_key ~ '^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,9}$'),
  issue_type          TEXT NOT NULL CHECK (char_length(issue_type) BETWEEN 1 AND 100),
  issue_updated       TEXT NOT NULL,
  summary             TEXT NOT NULL CHECK (char_length(summary) <= 1000),
  status              TEXT NOT NULL CHECK (char_length(status) <= 100),
  components          TEXT[] NOT NULL DEFAULT '{}',
  acceptance_criteria TEXT NOT NULL DEFAULT '' CHECK (char_length(acceptance_criteria) <= 10000),
  linked_keys         TEXT[] NOT NULL DEFAULT '{}',
  content             TEXT NOT NULL CHECK (char_length(content) <= 20000),
  content_digest      TEXT NOT NULL CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  embedding           extensions.vector(1536) NOT NULL,
  embedding_model     TEXT NOT NULL,
  indexed_at          TEXT NOT NULL,
  UNIQUE (application_id, issue_key)
);

CREATE TABLE IF NOT EXISTS rag_jira_bugs (
  id              TEXT PRIMARY KEY,
  application_id  TEXT NOT NULL REFERENCES applications(id),
  issue_key       TEXT NOT NULL CHECK (issue_key ~ '^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,9}$'),
  issue_type      TEXT NOT NULL CHECK (char_length(issue_type) BETWEEN 1 AND 100),
  issue_updated   TEXT NOT NULL,
  summary         TEXT NOT NULL CHECK (char_length(summary) <= 1000),
  status          TEXT NOT NULL CHECK (char_length(status) <= 100),
  components      TEXT[] NOT NULL DEFAULT '{}',
  linked_keys     TEXT[] NOT NULL DEFAULT '{}',
  severity        TEXT CHECK (severity IS NULL OR char_length(severity) <= 100),
  root_cause      TEXT CHECK (root_cause IS NULL OR char_length(root_cause) <= 10000),
  resolution      TEXT CHECK (resolution IS NULL OR char_length(resolution) <= 200),
  resolved_at     TEXT,
  content         TEXT NOT NULL CHECK (char_length(content) <= 20000),
  content_digest  TEXT NOT NULL CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  embedding       extensions.vector(1536) NOT NULL,
  embedding_model TEXT NOT NULL,
  indexed_at      TEXT NOT NULL,
  UNIQUE (application_id, issue_key)
);

CREATE TABLE IF NOT EXISTS rag_jira_incidents (
  id                 TEXT PRIMARY KEY,
  application_id     TEXT NOT NULL REFERENCES applications(id),
  issue_key          TEXT NOT NULL CHECK (issue_key ~ '^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,9}$'),
  issue_type         TEXT NOT NULL CHECK (char_length(issue_type) BETWEEN 1 AND 100),
  issue_updated      TEXT NOT NULL,
  summary            TEXT NOT NULL CHECK (char_length(summary) <= 1000),
  status             TEXT NOT NULL CHECK (char_length(status) <= 100),
  components         TEXT[] NOT NULL DEFAULT '{}',
  linked_keys        TEXT[] NOT NULL DEFAULT '{}',
  impact             TEXT CHECK (impact IS NULL OR char_length(impact) <= 10000),
  rca                TEXT CHECK (rca IS NULL OR char_length(rca) <= 10000),
  preventive_actions TEXT CHECK (preventive_actions IS NULL OR char_length(preventive_actions) <= 10000),
  occurred_at        TEXT,
  content            TEXT NOT NULL CHECK (char_length(content) <= 20000),
  content_digest     TEXT NOT NULL CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  embedding          extensions.vector(1536) NOT NULL,
  embedding_model    TEXT NOT NULL,
  indexed_at         TEXT NOT NULL,
  UNIQUE (application_id, issue_key)
);

CREATE TABLE IF NOT EXISTS rag_xray_tests (
  id                TEXT PRIMARY KEY,
  application_id    TEXT NOT NULL REFERENCES applications(id),
  test_key          TEXT NOT NULL CHECK (test_key ~ '^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,9}$'),
  test_type         TEXT NOT NULL CHECK (char_length(test_type) BETWEEN 1 AND 100),
  summary           TEXT NOT NULL CHECK (char_length(summary) <= 1000),
  steps             TEXT NOT NULL DEFAULT '' CHECK (char_length(steps) <= 20000),
  linked_issue_keys TEXT[] NOT NULL DEFAULT '{}',
  last_run_status   TEXT CHECK (last_run_status IS NULL OR char_length(last_run_status) <= 100),
  last_run_at       TEXT,
  test_updated      TEXT NOT NULL,
  content           TEXT NOT NULL CHECK (char_length(content) <= 20000),
  content_digest    TEXT NOT NULL CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  embedding         extensions.vector(1536) NOT NULL,
  embedding_model   TEXT NOT NULL,
  indexed_at        TEXT NOT NULL,
  UNIQUE (application_id, test_key)
);

CREATE INDEX IF NOT EXISTS rag_api_endpoints_embedding ON rag_api_endpoints USING hnsw (embedding extensions.vector_cosine_ops);
CREATE INDEX IF NOT EXISTS rag_jira_stories_embedding ON rag_jira_stories USING hnsw (embedding extensions.vector_cosine_ops);
CREATE INDEX IF NOT EXISTS rag_jira_bugs_embedding ON rag_jira_bugs USING hnsw (embedding extensions.vector_cosine_ops);
CREATE INDEX IF NOT EXISTS rag_jira_incidents_embedding ON rag_jira_incidents USING hnsw (embedding extensions.vector_cosine_ops);
CREATE INDEX IF NOT EXISTS rag_xray_tests_embedding ON rag_xray_tests USING hnsw (embedding extensions.vector_cosine_ops);

-- Row-level security on every collection, for every non-owner role: a row is visible (and writable) only to a
-- connection whose own process id is scoped to that row's application. No scope row, no rows (fails closed).
-- The subquery names pg_backend_pid() itself, so another connection's scope never applies.
ALTER TABLE rag_api_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag_jira_stories ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag_jira_bugs ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag_jira_incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag_xray_tests ENABLE ROW LEVEL SECURITY;
CREATE POLICY rag_api_endpoints_scoped ON rag_api_endpoints
  USING (application_id = (SELECT s.application_id FROM rag_scopes s WHERE s.pid = pg_backend_pid()))
  WITH CHECK (application_id = (SELECT s.application_id FROM rag_scopes s WHERE s.pid = pg_backend_pid()));
CREATE POLICY rag_jira_stories_scoped ON rag_jira_stories
  USING (application_id = (SELECT s.application_id FROM rag_scopes s WHERE s.pid = pg_backend_pid()))
  WITH CHECK (application_id = (SELECT s.application_id FROM rag_scopes s WHERE s.pid = pg_backend_pid()));
CREATE POLICY rag_jira_bugs_scoped ON rag_jira_bugs
  USING (application_id = (SELECT s.application_id FROM rag_scopes s WHERE s.pid = pg_backend_pid()))
  WITH CHECK (application_id = (SELECT s.application_id FROM rag_scopes s WHERE s.pid = pg_backend_pid()));
CREATE POLICY rag_jira_incidents_scoped ON rag_jira_incidents
  USING (application_id = (SELECT s.application_id FROM rag_scopes s WHERE s.pid = pg_backend_pid()))
  WITH CHECK (application_id = (SELECT s.application_id FROM rag_scopes s WHERE s.pid = pg_backend_pid()));
CREATE POLICY rag_xray_tests_scoped ON rag_xray_tests
  USING (application_id = (SELECT s.application_id FROM rag_scopes s WHERE s.pid = pg_backend_pid()))
  WITH CHECK (application_id = (SELECT s.application_id FROM rag_scopes s WHERE s.pid = pg_backend_pid()));

-- Where each source was last indexed, so every Evaluate re-indexes only what changed (D3).
CREATE TABLE IF NOT EXISTS index_cursors (
  application_id TEXT NOT NULL REFERENCES applications(id),
  target         TEXT NOT NULL CHECK (target IN ('CODE_GRAPH','POLICY_GRAPH','API_DOCS','JIRA','XRAY')),
  cursor         TEXT NOT NULL CHECK (jsonb_typeof(cursor::jsonb) = 'object'),
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (application_id, target)
);

-- Every indexing pass, full (registration or manual) or incremental (each Evaluate). A failed or skipped source is
-- recorded; the evaluation continues and the reviewer sees the gap.
CREATE TABLE IF NOT EXISTS index_runs (
  id             TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES applications(id),
  evaluation_id  TEXT REFERENCES evaluations(id),
  trigger        TEXT NOT NULL CHECK (trigger IN ('REGISTRATION','EVALUATE','MANUAL')),
  target         TEXT NOT NULL CHECK (target IN ('CODE_GRAPH','POLICY_GRAPH','API_DOCS','JIRA','XRAY')),
  status         TEXT NOT NULL CHECK (status IN ('RUNNING','DONE','FAILED','SKIPPED')),
  from_version   TEXT,
  to_version     TEXT,
  items_added    INTEGER NOT NULL DEFAULT 0 CHECK (items_added >= 0),
  items_updated  INTEGER NOT NULL DEFAULT 0 CHECK (items_updated >= 0),
  items_removed  INTEGER NOT NULL DEFAULT 0 CHECK (items_removed >= 0),
  failure_code   TEXT CHECK (failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{1,79}$'),
  note           TEXT CHECK (note IS NULL OR char_length(note) <= 2000),
  started_at     TEXT NOT NULL,
  finished_at    TEXT,
  CHECK ((status = 'RUNNING') = (finished_at IS NULL)),
  CHECK ((status IN ('FAILED','SKIPPED')) = (failure_code IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS index_runs_application ON index_runs (application_id, started_at DESC);
-- At most one run per application and target at a time.
CREATE UNIQUE INDEX IF NOT EXISTS index_runs_one_running ON index_runs (application_id, target) WHERE status = 'RUNNING';
