-- Obligation-workflow add-on, version 2 of its own ledger (evaluation_migrations): change capture.
-- Spec: spec/obligation-workflow/DATA-MODEL.md §2. Additive: `changes` and `change_revisions` are unchanged.
-- Conventions as before: ISO-8601 TEXT timestamps; JSON as TEXT checked to be an array or object.

-- What a captured change adds to `changes`: its type, components, acceptance criteria and linked issues.
CREATE TABLE IF NOT EXISTS change_details (
  change_id           TEXT PRIMARY KEY REFERENCES changes(id),
  change_type         TEXT NOT NULL CHECK (change_type IN ('FEATURE','BUG_FIX','SECURITY','REFACTOR','CONFIGURATION','OTHER')),
  components          TEXT NOT NULL CHECK (jsonb_typeof(components::jsonb) = 'array'),
  acceptance_criteria TEXT NOT NULL CHECK (jsonb_typeof(acceptance_criteria::jsonb) = 'array'),
  linked_issue_keys   TEXT NOT NULL CHECK (jsonb_typeof(linked_issue_keys::jsonb) = 'array'),
  origin              TEXT NOT NULL CHECK (origin IN ('FORM','JIRA')),
  created_by          TEXT NOT NULL,
  created_at          TEXT NOT NULL
);

-- A Jira issue read for one person, to confirm within a few minutes (Increment 5 rule: actor-bound,
-- short-lived, revalidated on confirm). `used_at` is set by the one confirmation that consumed it.
CREATE TABLE IF NOT EXISTS jira_import_previews (
  id              TEXT PRIMARY KEY,
  application_id  TEXT NOT NULL REFERENCES applications(id),
  actor           TEXT NOT NULL,
  issue_key       TEXT NOT NULL CHECK (issue_key ~ '^[A-Z][A-Z0-9_]{1,9}-[1-9][0-9]{0,8}$'),
  issue_updated   TEXT NOT NULL,
  snapshot        TEXT NOT NULL CHECK (jsonb_typeof(snapshot::jsonb) = 'object'),
  snapshot_digest TEXT NOT NULL CHECK (snapshot_digest ~ '^sha256:[0-9a-f]{64}$'),
  created_at      TEXT NOT NULL,
  expires_at      BIGINT NOT NULL,
  used_at         TEXT
);
CREATE INDEX IF NOT EXISTS jira_import_previews_by_actor ON jira_import_previews (actor, created_at);

-- What a change was created from, kept for ever: the issue, its version and the exact snapshot.
CREATE TABLE IF NOT EXISTS change_jira_imports (
  change_id       TEXT PRIMARY KEY REFERENCES changes(id),
  application_id  TEXT NOT NULL REFERENCES applications(id),
  preview_id      TEXT NOT NULL UNIQUE REFERENCES jira_import_previews(id),
  issue_key       TEXT NOT NULL CHECK (issue_key ~ '^[A-Z][A-Z0-9_]{1,9}-[1-9][0-9]{0,8}$'),
  issue_updated   TEXT NOT NULL,
  snapshot        TEXT NOT NULL CHECK (jsonb_typeof(snapshot::jsonb) = 'object'),
  snapshot_digest TEXT NOT NULL CHECK (snapshot_digest ~ '^sha256:[0-9a-f]{64}$'),
  imported_by     TEXT NOT NULL,
  imported_at     TEXT NOT NULL
);
