-- Obligation-workflow add-on, version 17: a test that disagrees with its obligation (D30, spec/verification-workflow/SPEC-disposition.md).
-- Additive: no stored row is changed or removed.
--
-- The Test Coverage Analyst finds the disagreement, code checks both quotes, and an Author answers one question about it. It is found
-- by a coverage check, or by a conflict check: an Author's question to the analyst about one test that failed.

-- A conflict check compares one failed test, as it was at the commit it ran at, with one obligation. It moves forward only:
-- RUNNING -> DONE or FAILED. Only a failed one can be asked again, so nobody can ask until the wished answer comes.
CREATE TABLE IF NOT EXISTS test_conflict_checks (
  id                TEXT PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9-]{8,64}$'),
  frozen_set_id     TEXT NOT NULL,
  obligation_id     TEXT NOT NULL,
  result_id         TEXT NOT NULL REFERENCES verification_results(id),
  run_id            TEXT NOT NULL REFERENCES verification_runs(id),
  automation_commit TEXT NOT NULL CHECK (automation_commit ~ '^[0-9a-f]{40}$'),
  test_path         TEXT NOT NULL CHECK (char_length(test_path) BETWEEN 1 AND 500),
  test_line         INTEGER NOT NULL CHECK (test_line >= 1),
  test_title        TEXT NOT NULL CHECK (char_length(test_title) BETWEEN 1 AND 500),
  status            TEXT NOT NULL CHECK (status IN ('RUNNING', 'DONE', 'FAILED')),
  found             BOOLEAN,                            -- whether they disagree; NULL until it is done
  failure_code      TEXT CHECK (failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  failure_message   TEXT CHECK (failure_message IS NULL OR char_length(failure_message) BETWEEN 1 AND 500),
  request_key       TEXT NOT NULL CHECK (request_key ~ '^[A-Za-z0-9_-]{8,80}$'),
  ai_consent_id     TEXT NOT NULL REFERENCES ai_processing_consents(id),
  asked_by          TEXT NOT NULL CHECK (char_length(asked_by) BETWEEN 3 AND 320),
  asked_at          TEXT NOT NULL,
  finished_at       TEXT,
  FOREIGN KEY (frozen_set_id, obligation_id) REFERENCES frozen_set_items (set_id, obligation_id),
  UNIQUE (frozen_set_id, request_key),
  CHECK ((status = 'RUNNING') = (finished_at IS NULL)),
  CHECK ((status = 'DONE') = (found IS NOT NULL)),
  CHECK ((status = 'FAILED') = (failure_code IS NOT NULL)),
  CHECK ((failure_code IS NULL) = (failure_message IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS test_conflict_checks_once ON test_conflict_checks (frozen_set_id, obligation_id, automation_commit, test_path, test_line)
  WHERE status <> 'FAILED';

-- One disagreement: a line of a test and the text it contradicts, both copied exactly. The same one found twice is one question.
CREATE TABLE IF NOT EXISTS test_conflicts (
  id                   TEXT PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9-]{8,64}$'),
  frozen_set_id        TEXT NOT NULL,
  obligation_id        TEXT NOT NULL,
  coverage_check_id    TEXT REFERENCES coverage_checks(id),
  conflict_check_id    TEXT REFERENCES test_conflict_checks(id),
  automation_commit    TEXT NOT NULL CHECK (automation_commit ~ '^[0-9a-f]{40}$'),
  test_path            TEXT NOT NULL CHECK (char_length(test_path) BETWEEN 1 AND 500),
  test_line            INTEGER NOT NULL CHECK (test_line >= 1),
  test_title           TEXT NOT NULL CHECK (char_length(test_title) BETWEEN 1 AND 500),
  test_quote           TEXT NOT NULL CHECK (char_length(test_quote) BETWEEN 1 AND 500),
  obligation_quote     TEXT NOT NULL CHECK (char_length(obligation_quote) BETWEEN 1 AND 500),
  policy_obligation_id TEXT CHECK (policy_obligation_id IS NULL OR char_length(policy_obligation_id) BETWEEN 1 AND 100),   -- NULL: the obligation's own text
  reason               TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  model                TEXT NOT NULL CHECK (char_length(model) BETWEEN 1 AND 200),
  found_at             TEXT NOT NULL,
  FOREIGN KEY (frozen_set_id, obligation_id) REFERENCES frozen_set_items (set_id, obligation_id),
  CHECK (num_nonnulls(coverage_check_id, conflict_check_id) = 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS test_conflicts_once ON test_conflicts
  (frozen_set_id, obligation_id, automation_commit, test_path, test_line, hashtextextended(test_quote, 0), hashtextextended(obligation_quote, 0));

-- The Author's answers to it. Each is kept; the newest counts.
CREATE TABLE IF NOT EXISTS test_conflict_answers (
  conflict_id TEXT NOT NULL REFERENCES test_conflicts(id),
  number      INTEGER NOT NULL CHECK (number BETWEEN 1 AND 1000),
  answer      TEXT NOT NULL CHECK (answer IN ('TEST_WRONG', 'OBLIGATION_WRONG', 'NO_CONFLICT')),
  checks      TEXT CHECK (checks IS NULL OR checks IN ('ALL', 'PART')),     -- how much of the obligation the test checks, when they do not disagree
  reason      TEXT NOT NULL CHECK (char_length(reason) <= 500),
  answered_by TEXT NOT NULL CHECK (char_length(answered_by) BETWEEN 3 AND 320),
  answered_at TEXT NOT NULL,
  PRIMARY KEY (conflict_id, number),
  CHECK (checks IS NULL OR answer = 'NO_CONFLICT')
);

CREATE OR REPLACE FUNCTION test_conflict_check_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'CONFLICT_CHECK_IS_FINAL'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'RUNNING' THEN RAISE EXCEPTION 'CONFLICT_CHECK_STATUS'; END IF;
    IF NOT EXISTS (SELECT 1 FROM verification_results v JOIN verification_runs r ON r.frozen_set_id = v.frozen_set_id
        WHERE v.id = NEW.result_id AND r.id = NEW.run_id AND v.frozen_set_id = NEW.frozen_set_id AND r.status = 'COMPLETED'
          AND r.automation_commit = NEW.automation_commit) THEN
      RAISE EXCEPTION 'CONFLICT_CHECK_NEEDS_A_COMPLETED_RUN';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'RUNNING' THEN RAISE EXCEPTION 'CONFLICT_CHECK_IS_FINAL'; END IF;
  IF (to_jsonb(NEW) - '{status,found,failure_code,failure_message,finished_at}'::text[])
      <> (to_jsonb(OLD) - '{status,found,failure_code,failure_message,finished_at}'::text[]) THEN
    RAISE EXCEPTION 'CONFLICT_CHECK_IDENTITY_IS_FIXED';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS test_conflict_checks_keep ON test_conflict_checks;
CREATE TRIGGER test_conflict_checks_keep BEFORE INSERT OR UPDATE OR DELETE ON test_conflict_checks
  FOR EACH ROW EXECUTE FUNCTION test_conflict_check_keep();

-- A conflict comes only from a check of the same set that is still running: nobody can add one afterwards.
CREATE OR REPLACE FUNCTION test_conflict_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'CONFLICT_IS_FINAL'; END IF;
  IF NOT EXISTS (SELECT 1 FROM coverage_checks k WHERE k.id = NEW.coverage_check_id AND k.frozen_set_id = NEW.frozen_set_id AND k.status = 'RUNNING')
     AND NOT EXISTS (SELECT 1 FROM test_conflict_checks k WHERE k.id = NEW.conflict_check_id AND k.frozen_set_id = NEW.frozen_set_id AND k.status = 'RUNNING'
       AND k.obligation_id = NEW.obligation_id AND k.automation_commit = NEW.automation_commit AND k.test_path = NEW.test_path AND k.test_line = NEW.test_line) THEN
    RAISE EXCEPTION 'CONFLICT_NEEDS_A_RUNNING_CHECK';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS test_conflicts_keep ON test_conflicts;
CREATE TRIGGER test_conflicts_keep BEFORE INSERT OR UPDATE OR DELETE ON test_conflicts
  FOR EACH ROW EXECUTE FUNCTION test_conflict_keep();

CREATE OR REPLACE FUNCTION test_conflict_answer_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'CONFLICT_ANSWER_IS_FINAL'; END IF;
  IF NEW.number <> (SELECT count(*) + 1 FROM test_conflict_answers a WHERE a.conflict_id = NEW.conflict_id) THEN RAISE EXCEPTION 'CONFLICT_ANSWER_NUMBER'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS test_conflict_answers_keep ON test_conflict_answers;
CREATE TRIGGER test_conflict_answers_keep BEFORE INSERT OR UPDATE OR DELETE ON test_conflict_answers
  FOR EACH ROW EXECUTE FUNCTION test_conflict_answer_keep();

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
  'COVERAGE_READY', 'COVERAGE_FAILED', 'PLAN_READY', 'PLAN_STALE', 'RUN_ENDED', 'RESULT_READY', 'CONFLICT_FOUND'));
