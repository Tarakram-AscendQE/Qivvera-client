-- Obligation-workflow add-on, version 3 of its own ledger (evaluation_migrations): PR evaluation.
-- Spec: spec/obligation-workflow/DATA-MODEL.md §4 (evaluations, steps, events). Additive.
--
-- Statuses: QUEUED → INDEXING → ANALYSING → AWAITING_REVIEW → IN_REVIEW → FROZEN.
-- FAILED and INTERRUPTED stop a run but can be resumed; FROZEN, CANCELLED and SUPERSEDED are final.

CREATE TABLE IF NOT EXISTS evaluations (
  id              TEXT PRIMARY KEY,
  application_id  TEXT NOT NULL REFERENCES applications(id),
  change_id       TEXT NOT NULL REFERENCES changes(id),
  revision_id     TEXT NOT NULL REFERENCES change_revisions(id),   -- its source_revision is head_sha
  repository_id   BIGINT NOT NULL CHECK (repository_id > 0),
  repository      TEXT NOT NULL,
  pull_number     INTEGER NOT NULL CHECK (pull_number > 0),
  pr_title        TEXT NOT NULL,
  pr_url          TEXT NOT NULL CHECK (pr_url ~ '^https://github\.com/'),
  head_sha        TEXT NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  base_sha        TEXT NOT NULL CHECK (base_sha ~ '^[0-9a-f]{40}$'),
  status          TEXT NOT NULL CHECK (status IN ('QUEUED','INDEXING','ANALYSING','AWAITING_REVIEW','IN_REVIEW','FROZEN',
                                                  'FAILED','INTERRUPTED','CANCELLED','SUPERSEDED')),
  llm_model       TEXT NOT NULL,
  embedding_model TEXT NOT NULL,
  ai_consent_id   TEXT NOT NULL REFERENCES ai_processing_consents(id),
  tokens_used     INTEGER NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
  heartbeat_at    TEXT,
  requested_by    TEXT NOT NULL,
  request_key     TEXT NOT NULL CHECK (request_key ~ '^[A-Za-z0-9_-]{8,80}$'),
  failure_code    TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  finished_at     TEXT,
  superseded_by   TEXT REFERENCES evaluations(id) DEFERRABLE INITIALLY DEFERRED,  -- the new evaluation is inserted in the same transaction
  UNIQUE (requested_by, request_key),
  CHECK ((status IN ('FROZEN','CANCELLED','SUPERSEDED')) = (finished_at IS NOT NULL)),
  CHECK ((status = 'SUPERSEDED') = (superseded_by IS NOT NULL)),
  CHECK (status <> 'FAILED' OR failure_code IS NOT NULL)
);
-- At most one unfinished evaluation per change.
CREATE UNIQUE INDEX IF NOT EXISTS evaluations_one_open_per_change ON evaluations (change_id)
  WHERE status NOT IN ('FROZEN','CANCELLED','SUPERSEDED');
CREATE INDEX IF NOT EXISTS evaluations_by_pull ON evaluations (application_id, pull_number, head_sha);

-- What an evaluation is about never changes, and a final evaluation never changes at all.
CREATE OR REPLACE FUNCTION evaluation_keep_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.application_id <> OLD.application_id OR NEW.change_id <> OLD.change_id
     OR NEW.revision_id <> OLD.revision_id OR NEW.repository_id <> OLD.repository_id OR NEW.pull_number <> OLD.pull_number
     OR NEW.head_sha <> OLD.head_sha OR NEW.base_sha <> OLD.base_sha OR NEW.requested_by <> OLD.requested_by
     OR NEW.request_key <> OLD.request_key OR NEW.created_at <> OLD.created_at OR NEW.ai_consent_id <> OLD.ai_consent_id
     OR NEW.llm_model <> OLD.llm_model OR NEW.embedding_model <> OLD.embedding_model THEN
    RAISE EXCEPTION 'EVALUATION_IDENTITY_IS_FIXED';
  END IF;
  IF OLD.status IN ('FROZEN','CANCELLED','SUPERSEDED') THEN
    RAISE EXCEPTION 'EVALUATION_IS_FINAL';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS evaluations_keep_identity ON evaluations;
CREATE TRIGGER evaluations_keep_identity BEFORE UPDATE ON evaluations FOR EACH ROW EXECUTE FUNCTION evaluation_keep_identity();

-- One row per step attempt (at most 3: the first try and 2 retries, P-24). A resume continues after the last DONE step.
CREATE TABLE IF NOT EXISTS evaluation_steps (
  evaluation_id TEXT NOT NULL REFERENCES evaluations(id),
  step_key      TEXT NOT NULL CHECK (step_key ~ '^[a-z]+(\.[a-z_]+)*$'),
  attempt       INTEGER NOT NULL DEFAULT 1 CHECK (attempt BETWEEN 1 AND 3),
  status        TEXT NOT NULL CHECK (status IN ('QUEUED','RUNNING','DONE','FAILED','SKIPPED')),
  output        TEXT CHECK (output IS NULL OR jsonb_typeof(output::jsonb) = 'object'),
  tokens_in     INTEGER NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out    INTEGER NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  tool_calls    INTEGER NOT NULL DEFAULT 0 CHECK (tool_calls >= 0),
  failure_code  TEXT,
  started_at    TEXT,
  finished_at   TEXT,
  PRIMARY KEY (evaluation_id, step_key, attempt)
);

-- The progress timeline (polled every 2 s). Append-only: rows are never updated or deleted.
CREATE TABLE IF NOT EXISTS evaluation_events (
  evaluation_id TEXT NOT NULL REFERENCES evaluations(id),
  seq           BIGINT NOT NULL CHECK (seq > 0),
  step_key      TEXT,
  kind          TEXT NOT NULL CHECK (kind ~ '^[A-Z_]{2,40}$'),
  message       TEXT NOT NULL CHECK (length(message) <= 2000),
  data          TEXT CHECK (data IS NULL OR jsonb_typeof(data::jsonb) = 'object'),
  at            TEXT NOT NULL,
  PRIMARY KEY (evaluation_id, seq)
);
