-- Obligation-workflow add-on, version 14: the verification plan, the fourth step of verifying a frozen set
-- (spec/verification-workflow/SPEC-verification-plan.md). Additive: nothing existing is changed or removed.
--
-- A coverage check keeps every test it read, not only the ones it matched: a person can then add a test to a plan by name, and
-- the plan can find the environment check. NULL means "not recorded" (a check made before this, or with too many tests to
-- list); it is never filled in later. It is written with the check's end, which its trigger makes final.
ALTER TABLE coverage_checks ADD COLUMN IF NOT EXISTS test_list TEXT
  CHECK (test_list IS NULL OR jsonb_typeof(test_list::jsonb) = 'array');

-- A pinned policy obligation keeps the check its policy names for it and the policy's severity, as the files write them.
-- NULL means "not recorded" (a round from before this); '' means the policy names none. Never filled in later: rows are final.
ALTER TABLE policy_mapping_policies ADD COLUMN IF NOT EXISTS verifier TEXT CHECK (verifier IS NULL OR char_length(verifier) <= 100);
ALTER TABLE policy_mapping_policies ADD COLUMN IF NOT EXISTS check_name TEXT CHECK (check_name IS NULL OR char_length(check_name) <= 200);
ALTER TABLE policy_mapping_policies ADD COLUMN IF NOT EXISTS severity TEXT CHECK (severity IS NULL OR char_length(severity) <= 50);

-- One version of a set's verification plan: the canonical JSON code built (pins, lines, suites, environment check) and its
-- digest. Never changed: a change by the Author is the next version.
CREATE TABLE IF NOT EXISTS verification_plans (
  id                TEXT PRIMARY KEY,
  frozen_set_id     TEXT NOT NULL REFERENCES frozen_obligation_sets(id),
  version           INTEGER NOT NULL CHECK (version BETWEEN 1 AND 10000),
  coverage_check_id TEXT NOT NULL REFERENCES coverage_checks(id),
  mapping_round_id  TEXT NOT NULL REFERENCES policy_mapping_rounds(id),
  body              TEXT NOT NULL CHECK (jsonb_typeof(body::jsonb) = 'object'),
  digest            TEXT NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  request_key       TEXT NOT NULL CHECK (request_key ~ '^[A-Za-z0-9_-]{8,80}$'),
  created_by        TEXT NOT NULL CHECK (char_length(created_by) BETWEEN 3 AND 320),
  created_at        TEXT NOT NULL,
  UNIQUE (frozen_set_id, version),
  UNIQUE (frozen_set_id, request_key),
  UNIQUE (id, digest)
);

-- The Author's approval of one exact version: the digest they saw and both repositories' heads as GitHub gave them then.
CREATE TABLE IF NOT EXISTS verification_plan_approvals (
  plan_id           TEXT PRIMARY KEY,
  digest            TEXT NOT NULL,
  head_sha          TEXT NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  automation_commit TEXT NOT NULL CHECK (automation_commit ~ '^[0-9a-f]{40}$'),
  approved_by       TEXT NOT NULL CHECK (char_length(approved_by) BETWEEN 3 AND 320),
  approved_at       TEXT NOT NULL,
  FOREIGN KEY (plan_id, digest) REFERENCES verification_plans (id, digest)
);

-- What only GitHub could tell: a repository had moved on when approval was asked. Everything else that makes a plan out of
-- date is worked out from the stored pins when it is read.
CREATE TABLE IF NOT EXISTS verification_plan_findings (
  plan_id  TEXT PRIMARY KEY REFERENCES verification_plans(id),
  reason   TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 300),
  found_by TEXT NOT NULL CHECK (char_length(found_by) BETWEEN 3 AND 320),
  found_at TEXT NOT NULL
);

CREATE OR REPLACE FUNCTION verification_plan_is_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'PLAN_IS_FINAL'; END $$;
DROP TRIGGER IF EXISTS verification_plans_final ON verification_plans;
CREATE TRIGGER verification_plans_final BEFORE UPDATE OR DELETE ON verification_plans
  FOR EACH ROW EXECUTE FUNCTION verification_plan_is_final();
DROP TRIGGER IF EXISTS verification_plan_approvals_final ON verification_plan_approvals;
CREATE TRIGGER verification_plan_approvals_final BEFORE UPDATE OR DELETE ON verification_plan_approvals
  FOR EACH ROW EXECUTE FUNCTION verification_plan_is_final();
DROP TRIGGER IF EXISTS verification_plan_findings_final ON verification_plan_findings;
CREATE TRIGGER verification_plan_findings_final BEFORE UPDATE OR DELETE ON verification_plan_findings
  FOR EACH ROW EXECUTE FUNCTION verification_plan_is_final();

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
  'COVERAGE_READY', 'COVERAGE_FAILED', 'PLAN_READY', 'PLAN_STALE'));
