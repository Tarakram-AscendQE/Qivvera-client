-- Obligation-workflow add-on, version 15: running a plan's tests, the fifth step of verifying a frozen set
-- (spec/verification-workflow/SPEC-test-execution.md). Additive: nothing existing is changed or removed.

-- One run of an approved plan. Written before GitHub is asked; then only its progress and its end are recorded, and an ended
-- run never changes. `asked` is the exact list of tests it was started with.
CREATE TABLE IF NOT EXISTS verification_runs (
  id                    TEXT PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9-]{8,64}$'),
  frozen_set_id         TEXT NOT NULL REFERENCES frozen_obligation_sets(id),
  number                INTEGER NOT NULL CHECK (number BETWEEN 1 AND 10000),
  plan_id               TEXT NOT NULL REFERENCES verification_plan_approvals(plan_id),
  plan_digest           TEXT NOT NULL,
  trial                 BOOLEAN NOT NULL,
  head_sha              TEXT NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  automation_commit     TEXT NOT NULL CHECK (automation_commit ~ '^[0-9a-f]{40}$'),
  automation_repository TEXT NOT NULL CHECK (char_length(automation_repository) BETWEEN 3 AND 140),
  asked                 TEXT NOT NULL CHECK (jsonb_typeof(asked::jsonb) = 'array'),
  status                TEXT NOT NULL CHECK (status IN ('WAITING', 'RUNNING', 'COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED')),
  step                  TEXT CHECK (step IS NULL OR char_length(step) <= 200),
  github_run_id         BIGINT CHECK (github_run_id IS NULL OR github_run_id > 0),
  github_run_url        TEXT CHECK (github_run_url IS NULL OR char_length(github_run_url) <= 300),
  checked_at            TEXT,
  cancel_requested_by   TEXT CHECK (cancel_requested_by IS NULL OR char_length(cancel_requested_by) BETWEEN 3 AND 320),
  cancel_requested_at   TEXT,
  failure_code          TEXT CHECK (failure_code IS NULL OR char_length(failure_code) <= 100),
  failure_message       TEXT CHECK (failure_message IS NULL OR char_length(failure_message) <= 2000),
  request_key           TEXT NOT NULL CHECK (request_key ~ '^[A-Za-z0-9_-]{8,80}$'),
  created_by            TEXT NOT NULL CHECK (char_length(created_by) BETWEEN 3 AND 320),
  created_at            TEXT NOT NULL,
  finished_at           TEXT,
  UNIQUE (frozen_set_id, number),
  UNIQUE (frozen_set_id, request_key),
  FOREIGN KEY (plan_id, plan_digest) REFERENCES verification_plans (id, digest),
  CHECK ((status IN ('WAITING', 'RUNNING')) = (finished_at IS NULL)),
  CHECK ((status IN ('FAILED', 'TIMED_OUT', 'CANCELLED')) = (failure_code IS NOT NULL AND failure_message IS NOT NULL)),
  CHECK ((cancel_requested_by IS NULL) = (cancel_requested_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS verification_runs_one_active_per_set ON verification_runs (frozen_set_id) WHERE finished_at IS NULL;

-- What a completed run reported: the exact text and its SHA-256, once. Read by Qivvera from GitHub, never sent by a client.
CREATE TABLE IF NOT EXISTS verification_evidence (
  run_id      TEXT PRIMARY KEY REFERENCES verification_runs(id),
  body        TEXT NOT NULL CHECK (jsonb_typeof(body::jsonb) = 'object'),
  sha256      TEXT NOT NULL CHECK (sha256 = encode(sha256(convert_to(body, 'UTF8')), 'hex')),
  accepted_at TEXT NOT NULL
);

CREATE OR REPLACE FUNCTION verification_run_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'RUN_IS_FINAL'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'WAITING' THEN RAISE EXCEPTION 'RUN_STATUS'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.finished_at IS NOT NULL THEN RAISE EXCEPTION 'RUN_IS_FINAL'; END IF;
  IF (NEW.id, NEW.frozen_set_id, NEW.number, NEW.plan_id, NEW.plan_digest, NEW.trial, NEW.head_sha, NEW.automation_commit, NEW.automation_repository,
      NEW.asked, NEW.request_key, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.frozen_set_id, OLD.number, OLD.plan_id, OLD.plan_digest, OLD.trial, OLD.head_sha, OLD.automation_commit,
      OLD.automation_repository, OLD.asked, OLD.request_key, OLD.created_by, OLD.created_at)
     OR (OLD.github_run_id IS NOT NULL AND NEW.github_run_id IS DISTINCT FROM OLD.github_run_id)
     OR (OLD.cancel_requested_by IS NOT NULL AND NEW.cancel_requested_by IS DISTINCT FROM OLD.cancel_requested_by) THEN
    RAISE EXCEPTION 'RUN_IDENTITY_IS_FIXED';
  END IF;
  IF NEW.status = 'COMPLETED' AND NOT EXISTS (SELECT 1 FROM verification_evidence WHERE run_id = NEW.id) THEN RAISE EXCEPTION 'RUN_HAS_NO_EVIDENCE'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS verification_runs_keep ON verification_runs;
CREATE TRIGGER verification_runs_keep BEFORE INSERT OR UPDATE OR DELETE ON verification_runs
  FOR EACH ROW EXECUTE FUNCTION verification_run_keep();

CREATE OR REPLACE FUNCTION verification_evidence_keep() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ended TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'EVIDENCE_IS_FINAL'; END IF;
  SELECT finished_at INTO ended FROM verification_runs WHERE id = NEW.run_id FOR SHARE;
  IF ended IS NOT NULL THEN RAISE EXCEPTION 'RUN_IS_FINAL'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS verification_evidence_keep ON verification_evidence;
CREATE TRIGGER verification_evidence_keep BEFORE INSERT OR UPDATE OR DELETE ON verification_evidence
  FOR EACH ROW EXECUTE FUNCTION verification_evidence_keep();

DO $$
DECLARE existing TEXT;
BEGIN
  FOR existing IN
    SELECT c.conname FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'notifications'::regclass AND c.contype = 'c' AND array_length(c.conkey, 1) = 1 AND a.attname = 'kind'
  LOOP
    EXECUTE format('ALTER TABLE notifications DROP CONSTRAINT %I', existing);
  END LOOP;
END $$;

ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN (
  'REVIEW_WAITING', 'CLARIFICATION_ASKED', 'CLARIFICATION_ANSWERED', 'SET_FROZEN',
  'OBLIGATION_ACCEPTED', 'OBLIGATION_REJECTED', 'OBLIGATION_WITHDRAWN', 'SPECULATION_READY',
  'VERIFICATION_LINKS_READY', 'VERIFICATION_STOPPED', 'VERIFICATION_FAILED',
  'COVERAGE_READY', 'COVERAGE_FAILED', 'PLAN_READY', 'PLAN_STALE', 'RUN_ENDED'));
