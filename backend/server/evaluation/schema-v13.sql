-- Obligation-workflow add-on, version 13: test coverage, the second step of verifying a frozen set
-- (spec/verification-workflow/SPEC-test-coverage.md). Additive: two new tables, and the list of notification kinds grows by two.
-- No existing row, column or grant changes. Conventions as before: ISO-8601 TEXT timestamps, JSON as TEXT checked by jsonb_typeof.
--
-- A coverage check belongs to one submitted policy-mapping round. It moves forward only: RUNNING -> DONE or FAILED. Its items are
-- added only while it is RUNNING (saved by the backend for the agents service, P-32) and are never changed or deleted.

CREATE TABLE IF NOT EXISTS coverage_checks (
  id                    TEXT PRIMARY KEY,
  frozen_set_id         TEXT NOT NULL REFERENCES frozen_obligation_sets(id),
  mapping_round_id      TEXT NOT NULL REFERENCES policy_mapping_rounds(id),
  number                INTEGER NOT NULL CHECK (number BETWEEN 1 AND 10000),
  trial                 BOOLEAN NOT NULL,               -- started from a STOPPED round: it never clears INDETERMINATE (D23)
  status                TEXT NOT NULL CHECK (status IN ('RUNNING', 'DONE', 'FAILED')),
  automation_repository TEXT NOT NULL CHECK (automation_repository ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'),
  automation_commit     TEXT CHECK (automation_commit IS NULL OR automation_commit ~ '^[0-9a-f]{40}$'),
  automation_tests      INTEGER CHECK (automation_tests IS NULL OR automation_tests BETWEEN 0 AND 1000000),
  case_note             TEXT CHECK (case_note IS NULL OR char_length(case_note) BETWEEN 1 AND 300),    -- why the Xray tests were not read
  case_total            INTEGER NOT NULL CHECK (case_total BETWEEN 0 AND 1000000),
  model                 TEXT CHECK (model IS NULL OR char_length(model) BETWEEN 1 AND 200),
  note                  TEXT CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 500),
  failure_code          TEXT CHECK (failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  failure_message       TEXT CHECK (failure_message IS NULL OR char_length(failure_message) BETWEEN 1 AND 500),
  request_key           TEXT NOT NULL CHECK (request_key ~ '^[A-Za-z0-9_-]{8,80}$'),
  ai_consent_id         TEXT REFERENCES ai_processing_consents(id),
  started_by            TEXT NOT NULL CHECK (char_length(started_by) BETWEEN 3 AND 320),
  started_at            TEXT NOT NULL,
  finished_at           TEXT,
  UNIQUE (frozen_set_id, number),
  UNIQUE (frozen_set_id, request_key),
  CHECK ((status = 'RUNNING') = (finished_at IS NULL)),
  CHECK ((status = 'FAILED') = (failure_code IS NOT NULL)),
  CHECK ((failure_code IS NULL) = (failure_message IS NULL)),
  CHECK (status <> 'DONE' OR (automation_commit IS NOT NULL AND automation_tests IS NOT NULL)),
  CHECK (model IS NULL OR (ai_consent_id IS NOT NULL AND status = 'DONE'))
);
CREATE UNIQUE INDEX IF NOT EXISTS coverage_checks_one_running_per_set ON coverage_checks (frozen_set_id) WHERE status = 'RUNNING';

-- One accepted obligation of a check: its test script and test case statuses, and the snapshot of the tests behind them.
CREATE TABLE IF NOT EXISTS coverage_items (
  check_id           TEXT NOT NULL REFERENCES coverage_checks(id),
  obligation_id      TEXT NOT NULL REFERENCES obligations(id),
  obligation_version INTEGER NOT NULL CHECK (obligation_version >= 1),
  script_status      TEXT NOT NULL CHECK (script_status IN ('COVERED', 'NEEDS_UPDATE', 'MISSING', 'NOT_CONFIRMED', 'NOT_CHECKED')),
  script_reason      TEXT NOT NULL CHECK (char_length(script_reason) <= 500),
  case_status        TEXT NOT NULL CHECK (case_status IN ('COVERED', 'NEEDS_UPDATE', 'MISSING', 'NOT_CONFIRMED', 'NOT_CHECKED')),
  case_reason        TEXT NOT NULL CHECK (char_length(case_reason) <= 500),
  matches            TEXT NOT NULL CHECK (jsonb_typeof(matches::jsonb) = 'array'),
  PRIMARY KEY (check_id, obligation_id)
);

CREATE OR REPLACE FUNCTION coverage_check_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'COVERAGE_IS_FINAL'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'RUNNING' THEN RAISE EXCEPTION 'COVERAGE_CHECK_STATUS'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'RUNNING' THEN RAISE EXCEPTION 'COVERAGE_IS_FINAL'; END IF;
  IF NEW.id <> OLD.id OR NEW.frozen_set_id <> OLD.frozen_set_id OR NEW.mapping_round_id <> OLD.mapping_round_id OR NEW.number <> OLD.number
     OR NEW.trial <> OLD.trial OR NEW.automation_repository <> OLD.automation_repository OR NEW.case_note IS DISTINCT FROM OLD.case_note
     OR NEW.case_total <> OLD.case_total OR NEW.request_key <> OLD.request_key OR NEW.ai_consent_id IS DISTINCT FROM OLD.ai_consent_id
     OR NEW.started_by <> OLD.started_by OR NEW.started_at <> OLD.started_at THEN
    RAISE EXCEPTION 'COVERAGE_CHECK_IDENTITY_IS_FIXED';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS coverage_checks_keep ON coverage_checks;
CREATE TRIGGER coverage_checks_keep BEFORE INSERT OR UPDATE OR DELETE ON coverage_checks
  FOR EACH ROW EXECUTE FUNCTION coverage_check_keep();

CREATE OR REPLACE FUNCTION coverage_item_keep() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_status TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'COVERAGE_IS_FINAL'; END IF;
  SELECT status INTO current_status FROM coverage_checks WHERE id = NEW.check_id FOR SHARE;
  IF current_status IS NOT NULL AND current_status <> 'RUNNING' THEN RAISE EXCEPTION 'COVERAGE_IS_FINAL'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS coverage_items_keep ON coverage_items;
CREATE TRIGGER coverage_items_keep BEFORE INSERT OR UPDATE OR DELETE ON coverage_items
  FOR EACH ROW EXECUTE FUNCTION coverage_item_keep();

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
  'COVERAGE_READY', 'COVERAGE_FAILED'));
