-- Obligation-workflow add-on, version 1 of its own ledger (evaluation_migrations): application registration.
-- Spec: spec/obligation-workflow/DATA-MODEL.md §1. Additive: no existing table is changed.
--
-- Conventions as in the rest of the schema: timestamps are ISO-8601 TEXT, JSON is TEXT checked to be an object.
-- Secrets are AES-256-GCM ciphertext (backend/server/evaluation/credentials.mjs); the key is in
-- QIVVERA_CREDENTIAL_KEY and never in the database. No column here ever holds a secret in clear.

-- One row per integration of an application. Saved only after every check passed (status OK); a later
-- re-check or a replaced encryption key can mark it FAILED or KEY_CHANGED without deleting it.
CREATE TABLE IF NOT EXISTS application_integrations (
  application_id    TEXT NOT NULL REFERENCES applications(id),
  kind              TEXT NOT NULL CHECK (kind IN ('GITHUB_DEVELOPMENT','GITHUB_POLICIES','GITHUB_AUTOMATION',
                                                  'JIRA','XRAY','OPENROUTER')),
  config            TEXT NOT NULL CHECK (jsonb_typeof(config::jsonb) = 'object'),
  secret_ciphertext TEXT NOT NULL CHECK (secret_ciphertext <> ''),
  key_id            TEXT NOT NULL CHECK (key_id <> ''),
  status            TEXT NOT NULL CHECK (status IN ('OK','FAILED','KEY_CHANGED')),
  check_result      TEXT NOT NULL CHECK (jsonb_typeof(check_result::jsonb) = 'object'),
  checked_at        TEXT NOT NULL,
  updated_by        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (application_id, kind)
);

-- Qivvera roles per application (P-13, P-25). The registrant is granted AUTHOR by the web runtime; every
-- other grant and every revoke is made by the operator command line, and nobody grants a role to themselves.
CREATE TABLE IF NOT EXISTS application_roles (
  application_id TEXT NOT NULL REFERENCES applications(id),
  user_id        TEXT NOT NULL REFERENCES workspace_users(id),
  role           TEXT NOT NULL CHECK (role IN ('AUTHOR','POLICY_AUTHORITY','VIEWER')),
  granted_by     TEXT NOT NULL,
  granted_at     TEXT NOT NULL,
  PRIMARY KEY (application_id, user_id, role)
);
CREATE INDEX IF NOT EXISTS application_roles_by_user ON application_roles (user_id);

-- Which vector store and graph store the agents use, per tenant or per application. Written by the operator.
-- Today: TENANT/VECTOR pgvector (this schema) and TENANT/GRAPH neo4j (the tenant's own instance).
CREATE TABLE IF NOT EXISTS store_bindings (
  id                TEXT PRIMARY KEY,
  scope             TEXT NOT NULL CHECK (scope IN ('TENANT','APPLICATION')),
  application_id    TEXT REFERENCES applications(id),
  kind              TEXT NOT NULL CHECK (kind IN ('VECTOR','GRAPH')),
  provider          TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,39}$'),
  config            TEXT NOT NULL CHECK (jsonb_typeof(config::jsonb) = 'object'),
  secret_ciphertext TEXT,
  key_id            TEXT,
  created_by        TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  CHECK ((scope = 'TENANT') = (application_id IS NULL)),
  CHECK ((secret_ciphertext IS NULL) = (key_id IS NULL)),
  UNIQUE NULLS NOT DISTINCT (scope, application_id, kind)
);

-- Recorded consent before customer text is sent to an external model. EMBEDDING is given at registration,
-- before the first index; AGENTS at each Evaluate. Rows are never deleted; withdrawal is a timestamp.
CREATE TABLE IF NOT EXISTS ai_processing_consents (
  id             TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES applications(id),
  purpose        TEXT NOT NULL CHECK (purpose IN ('EMBEDDING','AGENTS')),
  provider       TEXT NOT NULL CHECK (provider IN ('openai','openrouter')),
  model          TEXT NOT NULL CHECK (model ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$'),
  confirmed_by   TEXT NOT NULL,
  confirmed_at   TEXT NOT NULL,
  withdrawn_by   TEXT,
  withdrawn_at   TEXT,
  CHECK ((withdrawn_at IS NULL) = (withdrawn_by IS NULL))
);
CREATE INDEX IF NOT EXISTS ai_processing_consents_by_application ON ai_processing_consents (application_id, purpose);
