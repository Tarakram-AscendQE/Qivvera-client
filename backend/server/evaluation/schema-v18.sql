-- Obligation-workflow add-on, version 18: Qivvera's own execution worker runs the tests (D31, spec/verification-workflow/
-- SPEC-execution-worker.md). Additive: no stored row is removed; every run stored so far is marked as run by GitHub.

-- What the Execution Agent proposes as start steps, asked once by an Author: before the first run, or after a run that could not start.
-- It moves forward only: RUNNING -> DONE or FAILED. `steps` is NULL when it found no steps that would help.
CREATE TABLE IF NOT EXISTS start_steps_proposals (
  id                TEXT PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9-]{8,64}$'),
  application_id    TEXT NOT NULL REFERENCES applications(id),
  frozen_set_id     TEXT NOT NULL REFERENCES frozen_obligation_sets(id),
  after_run_id      TEXT REFERENCES verification_runs(id),
  head_sha          TEXT NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  automation_commit TEXT CHECK (automation_commit IS NULL OR automation_commit ~ '^[0-9a-f]{40}$'),
  status            TEXT NOT NULL CHECK (status IN ('RUNNING', 'DONE', 'FAILED')),
  steps             TEXT CHECK (steps IS NULL OR (char_length(steps) <= 200000 AND jsonb_typeof(steps::jsonb) = 'object')),
  explanation       TEXT CHECK (explanation IS NULL OR char_length(explanation) BETWEEN 1 AND 2000),
  sources           TEXT CHECK (sources IS NULL OR (char_length(sources) <= 100000 AND jsonb_typeof(sources::jsonb) = 'array')),
  unsure            TEXT CHECK (unsure IS NULL OR (char_length(unsure) <= 10000 AND jsonb_typeof(unsure::jsonb) = 'array')),
  failure_code      TEXT CHECK (failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  failure_message   TEXT CHECK (failure_message IS NULL OR char_length(failure_message) BETWEEN 1 AND 500),
  request_key       TEXT NOT NULL CHECK (request_key ~ '^[A-Za-z0-9_-]{8,80}$'),
  ai_consent_id     TEXT NOT NULL REFERENCES ai_processing_consents(id),
  asked_by          TEXT NOT NULL CHECK (char_length(asked_by) BETWEEN 3 AND 320),
  asked_at          TEXT NOT NULL,
  finished_at       TEXT,
  UNIQUE (application_id, request_key),
  CHECK ((status = 'RUNNING') = (finished_at IS NULL)),
  CHECK ((status = 'FAILED') = (failure_code IS NOT NULL)),
  CHECK ((failure_code IS NULL) = (failure_message IS NULL)),
  CHECK (num_nonnulls(explanation, sources, unsure) = CASE WHEN status = 'DONE' THEN 3 ELSE 0 END),
  CHECK (status = 'DONE' OR steps IS NULL),
  CHECK (status <> 'DONE' OR automation_commit IS NOT NULL),
  CHECK (status <> 'DONE' OR steps IS NOT NULL OR after_run_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS start_steps_proposals_running ON start_steps_proposals (application_id) WHERE status = 'RUNNING';
CREATE OR REPLACE FUNCTION start_steps_proposal_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'PROPOSAL_IS_FINAL'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'RUNNING' THEN RAISE EXCEPTION 'PROPOSAL_STATUS'; END IF;
    -- Only a run that ended without results: the agent is never asked about a test that failed.
    IF NEW.after_run_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM verification_runs r WHERE r.id = NEW.after_run_id AND r.frozen_set_id = NEW.frozen_set_id
        AND r.status = 'FAILED' AND r.failure_code = 'RUN_FAILED' AND NOT EXISTS (SELECT 1 FROM verification_evidence e WHERE e.run_id = r.id)) THEN
      RAISE EXCEPTION 'PROPOSAL_NEEDS_A_RUN_WITHOUT_RESULTS';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'RUNNING' THEN RAISE EXCEPTION 'PROPOSAL_IS_FINAL'; END IF;
  IF (to_jsonb(NEW) - '{status,automation_commit,steps,explanation,sources,unsure,failure_code,failure_message,finished_at}'::text[])
      <> (to_jsonb(OLD) - '{status,automation_commit,steps,explanation,sources,unsure,failure_code,failure_message,finished_at}'::text[])
     OR (OLD.automation_commit IS NOT NULL AND NEW.automation_commit IS DISTINCT FROM OLD.automation_commit) THEN
    RAISE EXCEPTION 'PROPOSAL_IDENTITY_IS_FIXED';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS start_steps_proposals_keep ON start_steps_proposals;
CREATE TRIGGER start_steps_proposals_keep BEFORE INSERT OR UPDATE OR DELETE ON start_steps_proposals
  FOR EACH ROW EXECUTE FUNCTION start_steps_proposal_keep();

-- How one application is installed, built and started, and what its tests need. A version is written when an Author approves it, once. `proposal_id`: the
-- proposal the Author started from, if any; they may have changed it.
CREATE TABLE IF NOT EXISTS application_start_steps (
  id             TEXT PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9-]{8,64}$'),
  application_id TEXT NOT NULL REFERENCES applications(id),
  version        INTEGER NOT NULL CHECK (version BETWEEN 1 AND 10000),
  steps          TEXT NOT NULL CHECK (char_length(steps) <= 200000 AND jsonb_typeof(steps::jsonb) = 'object'),
  digest         TEXT NOT NULL CHECK (digest = 'sha256:' || encode(sha256(convert_to(steps, 'UTF8')), 'hex')),
  request_key    TEXT NOT NULL CHECK (request_key ~ '^[A-Za-z0-9_-]{8,80}$'),
  approved_by    TEXT NOT NULL CHECK (char_length(approved_by) BETWEEN 3 AND 320),
  approved_at    TEXT NOT NULL,
  proposal_id    TEXT REFERENCES start_steps_proposals(id),
  UNIQUE (application_id, version),
  UNIQUE (application_id, request_key)
);
CREATE OR REPLACE FUNCTION start_steps_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'START_STEPS_ARE_FINAL'; END IF;
  IF NEW.proposal_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM start_steps_proposals p
      WHERE p.id = NEW.proposal_id AND p.application_id = NEW.application_id AND p.status = 'DONE' AND p.steps IS NOT NULL) THEN
    RAISE EXCEPTION 'START_STEPS_NEED_THEIR_PROPOSAL';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS application_start_steps_keep ON application_start_steps;
CREATE TRIGGER application_start_steps_keep BEFORE INSERT OR UPDATE OR DELETE ON application_start_steps
  FOR EACH ROW EXECUTE FUNCTION start_steps_keep();

-- Who runs the tests. A worker takes a waiting run once and holds it with a lease that it renews; only the hash of the lease is stored.
-- `log` is the cleaned end of what the programs printed, and `images` the exact container images that were used.
ALTER TABLE verification_runs ADD COLUMN IF NOT EXISTS runner TEXT NOT NULL DEFAULT 'GITHUB' CHECK (runner IN ('GITHUB', 'WORKER'));
ALTER TABLE verification_runs ALTER COLUMN runner DROP DEFAULT;
ALTER TABLE verification_runs ADD COLUMN IF NOT EXISTS start_steps_id TEXT REFERENCES application_start_steps(id);
ALTER TABLE verification_runs ADD COLUMN IF NOT EXISTS worker_id TEXT CHECK (worker_id IS NULL OR worker_id ~ '^[A-Za-z0-9-]{8,64}$');
ALTER TABLE verification_runs ADD COLUMN IF NOT EXISTS claimed_at TEXT;
ALTER TABLE verification_runs ADD COLUMN IF NOT EXISTS lease_hash TEXT CHECK (lease_hash IS NULL OR lease_hash ~ '^[0-9a-f]{64}$');
ALTER TABLE verification_runs ADD COLUMN IF NOT EXISTS lease_until TEXT;
ALTER TABLE verification_runs ADD COLUMN IF NOT EXISTS images TEXT CHECK (images IS NULL OR jsonb_typeof(images::jsonb) = 'object');
ALTER TABLE verification_runs ADD COLUMN IF NOT EXISTS log TEXT CHECK (log IS NULL OR char_length(log) <= 20000);
ALTER TABLE verification_runs DROP CONSTRAINT IF EXISTS verification_runs_runner_fields;
ALTER TABLE verification_runs ADD CONSTRAINT verification_runs_runner_fields CHECK (
  (runner = 'WORKER') = (start_steps_id IS NOT NULL)
  AND (runner = 'GITHUB' OR (github_run_id IS NULL AND github_run_url IS NULL))
  AND num_nonnulls(worker_id, claimed_at, lease_hash, lease_until) IN (0, 4)
  AND (runner = 'WORKER' OR worker_id IS NULL)
  AND (runner = 'GITHUB' OR status NOT IN ('RUNNING', 'COMPLETED') OR worker_id IS NOT NULL)
  AND (runner = 'GITHUB' OR status <> 'COMPLETED' OR images IS NOT NULL));

CREATE OR REPLACE FUNCTION verification_run_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'RUN_IS_FINAL'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'WAITING' OR NEW.worker_id IS NOT NULL THEN RAISE EXCEPTION 'RUN_STATUS'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.finished_at IS NOT NULL THEN RAISE EXCEPTION 'RUN_IS_FINAL'; END IF;
  IF (NEW.id, NEW.frozen_set_id, NEW.number, NEW.plan_id, NEW.plan_digest, NEW.trial, NEW.head_sha, NEW.automation_commit, NEW.automation_repository,
      NEW.asked, NEW.request_key, NEW.created_by, NEW.created_at, NEW.runner, NEW.start_steps_id)
     IS DISTINCT FROM (OLD.id, OLD.frozen_set_id, OLD.number, OLD.plan_id, OLD.plan_digest, OLD.trial, OLD.head_sha, OLD.automation_commit,
      OLD.automation_repository, OLD.asked, OLD.request_key, OLD.created_by, OLD.created_at, OLD.runner, OLD.start_steps_id)
     OR (OLD.github_run_id IS NOT NULL AND NEW.github_run_id IS DISTINCT FROM OLD.github_run_id)
     OR (OLD.worker_id IS NOT NULL AND (NEW.worker_id, NEW.claimed_at, NEW.lease_hash) IS DISTINCT FROM (OLD.worker_id, OLD.claimed_at, OLD.lease_hash))
     OR (OLD.cancel_requested_by IS NOT NULL AND NEW.cancel_requested_by IS DISTINCT FROM OLD.cancel_requested_by) THEN
    RAISE EXCEPTION 'RUN_IDENTITY_IS_FIXED';
  END IF;
  IF NEW.status = 'COMPLETED' AND NOT EXISTS (SELECT 1 FROM verification_evidence WHERE run_id = NEW.id) THEN RAISE EXCEPTION 'RUN_HAS_NO_EVIDENCE'; END IF;
  RETURN NEW;
END $$;
