-- Obligation-workflow add-on, version 16: the result of a verification, the step after a completed test run
-- (spec/verification-workflow/SPEC-disposition.md). Additive: no stored row is changed or removed.

-- A test's message may hold characters jsonb refuses (a zero character, or half an emoji where the message was cut). Its evidence
-- could then not be stored, and the run could never end. The json type checks the form without decoding the text.
ALTER TABLE verification_evidence DROP CONSTRAINT IF EXISTS verification_evidence_body_check;
ALTER TABLE verification_evidence ADD CONSTRAINT verification_evidence_body_check CHECK (json_typeof(body::json) = 'object');

-- One result, worked out by code from the completed runs of a frozen set (result-rules.mjs): the canonical JSON with everything it
-- rests on, and its digest. Stored once, in the transaction that ends the run, and never changed: a later result is the next number.
CREATE TABLE IF NOT EXISTS verification_results (
  id            TEXT PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9-]{8,64}$'),
  frozen_set_id TEXT NOT NULL REFERENCES frozen_obligation_sets(id),
  number        INTEGER NOT NULL CHECK (number BETWEEN 1 AND 10000),
  run_id        TEXT NOT NULL REFERENCES verification_runs(id),
  disposition   TEXT NOT NULL CHECK (disposition IN ('READY', 'NOT_READY', 'INDETERMINATE')),
  body          TEXT NOT NULL CHECK (jsonb_typeof(body::jsonb) = 'object'),
  digest        TEXT NOT NULL CHECK (digest = 'sha256:' || encode(sha256(convert_to(body, 'UTF8')), 'hex')),
  created_at    TEXT NOT NULL,
  UNIQUE (frozen_set_id, number),
  CHECK (body::jsonb ->> 'disposition' = disposition)
);

-- Only a completed run of the same set that is not a trial can have a result.
CREATE OR REPLACE FUNCTION verification_result_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'RESULT_IS_FINAL'; END IF;
  IF NOT EXISTS (SELECT 1 FROM verification_runs r JOIN verification_evidence e ON e.run_id = r.id
      WHERE r.id = NEW.run_id AND r.frozen_set_id = NEW.frozen_set_id AND r.status = 'COMPLETED' AND NOT r.trial) THEN
    RAISE EXCEPTION 'RESULT_NEEDS_A_COMPLETED_RUN';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS verification_results_keep ON verification_results;
CREATE TRIGGER verification_results_keep BEFORE INSERT OR UPDATE OR DELETE ON verification_results
  FOR EACH ROW EXECUTE FUNCTION verification_result_keep();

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
  'COVERAGE_READY', 'COVERAGE_FAILED', 'PLAN_READY', 'PLAN_STALE', 'RUN_ENDED', 'RESULT_READY'));
