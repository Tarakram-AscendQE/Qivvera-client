-- Obligation-workflow add-on, version 11: policy mapping, the first step of verifying a frozen set
-- (spec/verification-workflow/SPEC-policy-mapping.md). Additive: six new tables, and the list of notification kinds grows by two.
-- No existing row, column or grant changes. Conventions as before: ISO-8601 TEXT timestamps, JSON as TEXT checked by jsonb_typeof.
--
-- Verification of a frozen set is a series of rounds. Round 1 reads the policies at the commit the frozen set recorded; each
-- "Check again" round reads the policies repository's head, and its commit is written once, when its proposals are saved.
-- A round moves forward only:  RUNNING -> AWAITING_AUTHOR -> PASSED | STOPPED,  or  RUNNING -> FAILED.
-- Every other row is written once and never changed or deleted. Rows of a round are added only while the round is open:
-- the pinned policies, proposals and suggestions while it is RUNNING (saved by the backend for the agents service), the
-- Author's own proposals while it is AWAITING_AUTHOR, and the decisions and items when the Author submits it. So every
-- write puts the rows in first and moves the round's status last, in one transaction. A round never changes after it ends.

CREATE TABLE IF NOT EXISTS policy_mapping_rounds (
  id                  TEXT PRIMARY KEY,
  frozen_set_id       TEXT NOT NULL REFERENCES frozen_obligation_sets(id),
  frozen_set_digest   TEXT NOT NULL CHECK (frozen_set_digest ~ '^sha256:[0-9a-f]{64}$'),
  round               INTEGER NOT NULL CHECK (round BETWEEN 1 AND 10000),
  policies_repository TEXT NOT NULL CHECK (policies_repository ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'),
  policies_ref        TEXT NOT NULL CHECK (policies_ref IN ('FROZEN_SET', 'HEAD')),      -- where the commit comes from
  policies_commit     TEXT CHECK (policies_commit IS NULL OR policies_commit ~ '^[0-9a-f]{40}$'),
  status              TEXT NOT NULL CHECK (status IN ('RUNNING', 'AWAITING_AUTHOR', 'PASSED', 'STOPPED', 'FAILED')),
  model               TEXT CHECK (model IS NULL OR char_length(model) BETWEEN 1 AND 200),    -- the model that proposed the links
  note                TEXT CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 500),      -- for example why nothing was proposed
  failure_code        TEXT CHECK (failure_code IS NULL OR failure_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  failure_message     TEXT CHECK (failure_message IS NULL OR char_length(failure_message) BETWEEN 1 AND 500),
  request_key         TEXT NOT NULL CHECK (request_key ~ '^[A-Za-z0-9_-]{8,80}$'),
  ai_consent_id       TEXT REFERENCES ai_processing_consents(id),                   -- the Author's AI confirmation for this round
  started_by          TEXT NOT NULL CHECK (char_length(started_by) BETWEEN 3 AND 320),
  started_at          TEXT NOT NULL,
  submitted_by        TEXT CHECK (submitted_by IS NULL OR char_length(submitted_by) BETWEEN 3 AND 320),
  submitted_at        TEXT,
  submit_request_key  TEXT CHECK (submit_request_key IS NULL OR submit_request_key ~ '^[A-Za-z0-9_-]{8,80}$'),   -- so a repeated submit returns the same result
  finished_at         TEXT,
  UNIQUE (frozen_set_id, round),
  UNIQUE (frozen_set_id, request_key),
  UNIQUE (id, policies_commit),                                  -- the pinned policies refer to the round at its commit
  -- Round 1 reads the frozen set's commit; every later round reads the head.
  CHECK ((round = 1) = (policies_ref = 'FROZEN_SET')),
  -- A round that reached the Author was read at one known commit.
  CHECK (status NOT IN ('AWAITING_AUTHOR', 'PASSED', 'STOPPED') OR policies_commit IS NOT NULL),
  -- ... and says who proposed its links, or why nothing was proposed. A running or failed round has neither yet.
  CHECK (status IN ('RUNNING', 'FAILED') OR model IS NOT NULL OR note IS NOT NULL),
  CHECK (status NOT IN ('RUNNING', 'FAILED') OR (model IS NULL AND note IS NULL)),
  -- A model proposed links only in a round whose Author confirmed sending the texts to it.
  CHECK (model IS NULL OR ai_consent_id IS NOT NULL),
  -- Failed: a code and a sentence, together. Submitted: who and when, together. Ended: when.
  CHECK ((status = 'FAILED') = (failure_code IS NOT NULL)),
  CHECK ((failure_code IS NULL) = (failure_message IS NULL)),
  CHECK ((status IN ('PASSED', 'STOPPED')) = (submitted_by IS NOT NULL)),
  CHECK ((submitted_by IS NULL) = (submitted_at IS NULL)),
  CHECK ((submitted_by IS NULL) = (submit_request_key IS NULL)),
  CHECK ((status IN ('RUNNING', 'AWAITING_AUTHOR')) = (finished_at IS NULL))
);
CREATE INDEX IF NOT EXISTS policy_mapping_rounds_by_set ON policy_mapping_rounds (frozen_set_id, round);
-- One round at a time per frozen set.
CREATE UNIQUE INDEX IF NOT EXISTS policy_mapping_rounds_one_open_per_set ON policy_mapping_rounds (frozen_set_id)
  WHERE status IN ('RUNNING', 'AWAITING_AUTHOR');

-- The round's pinned list: every policy obligation read at the round's commit, labelled P1, P2, ... for the Policy Analyst.
-- A link (proposed by the agents or added by the Author) is always one of these rows, so the snapshot is kept here once.
CREATE TABLE IF NOT EXISTS policy_mapping_policies (
  round_id             TEXT NOT NULL,
  label                TEXT NOT NULL CHECK (label ~ '^P[1-9][0-9]{0,4}$'),
  policy_id            TEXT NOT NULL CHECK (char_length(policy_id) BETWEEN 1 AND 100 AND policy_id NOT LIKE 'SUGGESTED-%'),
  policy_title         TEXT NOT NULL CHECK (char_length(policy_title) BETWEEN 1 AND 500),
  policy_obligation_id TEXT NOT NULL CHECK (char_length(policy_obligation_id) BETWEEN 1 AND 100 AND policy_obligation_id NOT LIKE 'SUGGESTED-%'),
  statement            TEXT NOT NULL CHECK (char_length(statement) BETWEEN 1 AND 4000),
  file                 TEXT NOT NULL CHECK (char_length(file) BETWEEN 1 AND 500),
  blob_sha             TEXT NOT NULL CHECK (blob_sha ~ '^[0-9a-f]{40}$'),
  commit_sha           TEXT NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  PRIMARY KEY (round_id, label),
  UNIQUE (round_id, policy_id, policy_obligation_id),
  FOREIGN KEY (round_id, commit_sha) REFERENCES policy_mapping_rounds (id, policies_commit)
);

-- A proposed link between one accepted obligation of the frozen set and one pinned policy obligation. The Policy Analyst's
-- carry a quote copied exactly from the statement and a reason; one the Author adds by hand carries neither.
CREATE TABLE IF NOT EXISTS policy_mapping_proposals (
  id                    TEXT PRIMARY KEY,
  round_id              TEXT NOT NULL REFERENCES policy_mapping_rounds(id),
  obligation_id         TEXT NOT NULL REFERENCES obligations(id),
  obligation_version    INTEGER NOT NULL CHECK (obligation_version >= 1),
  policy_label          TEXT NOT NULL,
  quote                 TEXT CHECK (quote IS NULL OR char_length(quote) BETWEEN 1 AND 1000),
  reason                TEXT CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 1000),
  proposed_by           TEXT NOT NULL CHECK (char_length(proposed_by) BETWEEN 3 AND 320),
  unchanged_since_round INTEGER CHECK (unchanged_since_round IS NULL OR unchanged_since_round >= 1),
  created_at            TEXT NOT NULL,
  UNIQUE (id, round_id),
  UNIQUE (round_id, obligation_id, policy_label),
  FOREIGN KEY (round_id, policy_label) REFERENCES policy_mapping_policies (round_id, label),
  CHECK ((proposed_by = 'agent.policy_analyst') = (quote IS NOT NULL)),
  CHECK ((quote IS NULL) = (reason IS NULL))
);
CREATE INDEX IF NOT EXISTS policy_mapping_proposals_by_round ON policy_mapping_proposals (round_id, obligation_id);

-- The Author's decision on each proposal, all written together when the round is submitted.
CREATE TABLE IF NOT EXISTS policy_mapping_decisions (
  proposal_id TEXT PRIMARY KEY,
  round_id    TEXT NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('CONFIRM', 'REMOVE')),
  decided_by  TEXT NOT NULL CHECK (char_length(decided_by) BETWEEN 3 AND 320),
  decided_at  TEXT NOT NULL,
  FOREIGN KEY (proposal_id, round_id) REFERENCES policy_mapping_proposals (id, round_id)
);
CREATE INDEX IF NOT EXISTS policy_mapping_decisions_by_round ON policy_mapping_decisions (round_id);

-- Per accepted obligation of a submitted round: LINKED (at least one confirmed link) or NO_POLICY.
CREATE TABLE IF NOT EXISTS policy_mapping_items (
  round_id           TEXT NOT NULL REFERENCES policy_mapping_rounds(id),
  obligation_id      TEXT NOT NULL REFERENCES obligations(id),
  obligation_version INTEGER NOT NULL CHECK (obligation_version >= 1),
  state              TEXT NOT NULL CHECK (state IN ('LINKED', 'NO_POLICY')),
  PRIMARY KEY (round_id, obligation_id)
);

-- A policy the Policy Analyst suggests someone could add. It has no authority: it is never a link, never written to the policy
-- graph and never given to the profile rules. Its severity is shown only. The YAML is copy-ready text in the policies
-- repository's own format, for the repository's owner to add if they choose.
CREATE TABLE IF NOT EXISTS suggested_policies (
  id             TEXT PRIMARY KEY,
  round_id       TEXT NOT NULL REFERENCES policy_mapping_rounds(id),
  obligation_id  TEXT NOT NULL REFERENCES obligations(id),
  label          TEXT NOT NULL CHECK (label ~ '^SUGGESTED-[1-9][0-9]{0,3}$'),
  title          TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  rule           TEXT NOT NULL CHECK (char_length(rule) BETWEEN 1 AND 2000),
  shown_severity TEXT NOT NULL CHECK (shown_severity IN ('low', 'medium', 'high', 'critical')),
  reasons        TEXT NOT NULL CHECK (jsonb_typeof(reasons::jsonb) = 'array'),
  yaml_text      TEXT NOT NULL CHECK (char_length(yaml_text) BETWEEN 1 AND 8000),
  created_at     TEXT NOT NULL,
  UNIQUE (round_id, label)
);
CREATE INDEX IF NOT EXISTS suggested_policies_by_round ON suggested_policies (round_id, obligation_id);

-- A round: identity fixed (its AI confirmation included), status forward only, the commit written once (a "Check again" round's, while it runs), the model
-- and the note written once with the move to AWAITING_AUTHOR, a round that has ended never changed. Never deleted.
CREATE OR REPLACE FUNCTION policy_mapping_round_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'POLICY_MAPPING_IS_FINAL'; END IF;
  IF NEW.id <> OLD.id OR NEW.frozen_set_id <> OLD.frozen_set_id OR NEW.frozen_set_digest <> OLD.frozen_set_digest OR NEW.round <> OLD.round
     OR NEW.policies_repository <> OLD.policies_repository OR NEW.policies_ref <> OLD.policies_ref OR NEW.request_key <> OLD.request_key
     OR NEW.ai_consent_id IS DISTINCT FROM OLD.ai_consent_id OR NEW.started_by <> OLD.started_by OR NEW.started_at <> OLD.started_at THEN
    RAISE EXCEPTION 'POLICY_MAPPING_ROUND_IDENTITY_IS_FIXED';
  END IF;
  IF OLD.status IN ('PASSED', 'STOPPED', 'FAILED') THEN RAISE EXCEPTION 'POLICY_MAPPING_ROUND_IS_FINAL'; END IF;
  IF NOT (NEW.status = OLD.status
          OR (OLD.status, NEW.status) IN (('RUNNING', 'AWAITING_AUTHOR'), ('RUNNING', 'FAILED'),
                                          ('AWAITING_AUTHOR', 'PASSED'), ('AWAITING_AUTHOR', 'STOPPED'))) THEN
    RAISE EXCEPTION 'POLICY_MAPPING_ROUND_STATUS';
  END IF;
  IF NEW.policies_commit IS DISTINCT FROM OLD.policies_commit
     AND (OLD.policies_commit IS NOT NULL OR OLD.policies_ref <> 'HEAD' OR OLD.status <> 'RUNNING') THEN
    RAISE EXCEPTION 'POLICY_MAPPING_COMMIT_IS_FIXED';
  END IF;
  IF (NEW.model IS DISTINCT FROM OLD.model OR NEW.note IS DISTINCT FROM OLD.note) AND OLD.status <> 'RUNNING' THEN
    RAISE EXCEPTION 'POLICY_MAPPING_ROUND_CONTENT_IS_FIXED';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS policy_mapping_rounds_keep ON policy_mapping_rounds;
CREATE TRIGGER policy_mapping_rounds_keep BEFORE UPDATE OR DELETE ON policy_mapping_rounds
  FOR EACH ROW EXECUTE FUNCTION policy_mapping_round_keep();

-- Every other row: written once, never changed or deleted.
CREATE OR REPLACE FUNCTION policy_mapping_is_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'POLICY_MAPPING_IS_FINAL';
END $$;
DROP TRIGGER IF EXISTS policy_mapping_policies_final ON policy_mapping_policies;
CREATE TRIGGER policy_mapping_policies_final BEFORE UPDATE OR DELETE ON policy_mapping_policies
  FOR EACH ROW EXECUTE FUNCTION policy_mapping_is_final();
DROP TRIGGER IF EXISTS policy_mapping_proposals_final ON policy_mapping_proposals;
CREATE TRIGGER policy_mapping_proposals_final BEFORE UPDATE OR DELETE ON policy_mapping_proposals
  FOR EACH ROW EXECUTE FUNCTION policy_mapping_is_final();
DROP TRIGGER IF EXISTS policy_mapping_decisions_final ON policy_mapping_decisions;
CREATE TRIGGER policy_mapping_decisions_final BEFORE UPDATE OR DELETE ON policy_mapping_decisions
  FOR EACH ROW EXECUTE FUNCTION policy_mapping_is_final();
DROP TRIGGER IF EXISTS policy_mapping_items_final ON policy_mapping_items;
CREATE TRIGGER policy_mapping_items_final BEFORE UPDATE OR DELETE ON policy_mapping_items
  FOR EACH ROW EXECUTE FUNCTION policy_mapping_is_final();
DROP TRIGGER IF EXISTS suggested_policies_final ON suggested_policies;
CREATE TRIGGER suggested_policies_final BEFORE UPDATE OR DELETE ON suggested_policies
  FOR EACH ROW EXECUTE FUNCTION policy_mapping_is_final();

-- Rows are added to a round only while it is open, and only at its step (see the top of this file). The round's row is locked
-- for the check, so a submit or a save running at the same time waits instead of slipping a row in after the round ended.
CREATE OR REPLACE FUNCTION policy_mapping_round_is_open() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_status TEXT;
BEGIN
  SELECT status INTO current_status FROM policy_mapping_rounds WHERE id = NEW.round_id FOR SHARE;
  IF current_status IS NULL THEN RETURN NEW; END IF;              -- the foreign key refuses an unknown round
  IF TG_TABLE_NAME IN ('policy_mapping_policies', 'suggested_policies') AND current_status = 'RUNNING' THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'policy_mapping_proposals' AND current_status IN ('RUNNING', 'AWAITING_AUTHOR') THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME IN ('policy_mapping_decisions', 'policy_mapping_items') AND current_status = 'AWAITING_AUTHOR' THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'POLICY_MAPPING_ROUND_NOT_OPEN';
END $$;
DROP TRIGGER IF EXISTS policy_mapping_policies_open ON policy_mapping_policies;
CREATE TRIGGER policy_mapping_policies_open BEFORE INSERT ON policy_mapping_policies
  FOR EACH ROW EXECUTE FUNCTION policy_mapping_round_is_open();
DROP TRIGGER IF EXISTS policy_mapping_proposals_open ON policy_mapping_proposals;
CREATE TRIGGER policy_mapping_proposals_open BEFORE INSERT ON policy_mapping_proposals
  FOR EACH ROW EXECUTE FUNCTION policy_mapping_round_is_open();
DROP TRIGGER IF EXISTS policy_mapping_decisions_open ON policy_mapping_decisions;
CREATE TRIGGER policy_mapping_decisions_open BEFORE INSERT ON policy_mapping_decisions
  FOR EACH ROW EXECUTE FUNCTION policy_mapping_round_is_open();
DROP TRIGGER IF EXISTS policy_mapping_items_open ON policy_mapping_items;
CREATE TRIGGER policy_mapping_items_open BEFORE INSERT ON policy_mapping_items
  FOR EACH ROW EXECUTE FUNCTION policy_mapping_round_is_open();
DROP TRIGGER IF EXISTS suggested_policies_open ON suggested_policies;
CREATE TRIGGER suggested_policies_open BEFORE INSERT ON suggested_policies
  FOR EACH ROW EXECUTE FUNCTION policy_mapping_round_is_open();

-- A round is created RUNNING: it fails or reaches the Author from there.
CREATE OR REPLACE FUNCTION policy_mapping_round_starts_running() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'RUNNING' THEN RAISE EXCEPTION 'POLICY_MAPPING_ROUND_STATUS'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS policy_mapping_rounds_start ON policy_mapping_rounds;
CREATE TRIGGER policy_mapping_rounds_start BEFORE INSERT ON policy_mapping_rounds
  FOR EACH ROW EXECUTE FUNCTION policy_mapping_round_starts_running();

-- Three notification kinds:
--   VERIFICATION_LINKS_READY  a round's proposals are saved; the Author who started it is told
--   VERIFICATION_STOPPED      a submitted round found an obligation with no policy; every Author and Policy Authority is told
--   VERIFICATION_FAILED       a round failed after its start had answered (the user's decision 3a, 2026-12-24); its starter is told
-- Version 7 named the constraint, but it is still found in the catalogue (the one that guards only `kind`), as version 7 did,
-- so that running this file again leaves exactly one such constraint.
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
  'VERIFICATION_LINKS_READY', 'VERIFICATION_STOPPED', 'VERIFICATION_FAILED'));
