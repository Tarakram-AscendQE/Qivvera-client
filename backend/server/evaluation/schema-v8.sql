-- Obligation-workflow add-on, version 8: agent-speculated obligations (spec/obligation-workflow/SPEC-speculated-obligations.md).
-- Additive: one new table, and the list of values `obligation_details.origin` may hold grows by one. No existing row or grant changes.
--
-- A speculation is an idea the agents raised with NO evidence behind it. It is kept apart from the evidence-backed candidates:
-- it has no confidence number (a self-reported 0 to 1 beside it would be read as evidence strength), no citations, and the
-- facts that prompted it are context only. What the Critic said about it is stored with it and never replaced.
--
-- Written once by the backend for the agents service (kept as PROPOSED, or DROPPED with who dropped it and why); afterwards
-- only the Author's decision can be recorded: SUBMITTED (with the obligation it created) or DISMISSED. A trigger keeps the
-- content and the Critic's words fixed and makes every final row final.
CREATE TABLE IF NOT EXISTS speculated_obligations (
  id                  TEXT PRIMARY KEY,
  evaluation_id       TEXT NOT NULL REFERENCES evaluations(id),
  title               TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  statement           TEXT NOT NULL CHECK (char_length(statement) BETWEEN 1 AND 4000),
  category            TEXT NOT NULL CHECK (char_length(category) BETWEEN 1 AND 100),
  suggested_severity  TEXT NOT NULL CHECK (suggested_severity IN ('LOW','MEDIUM','HIGH','CRITICAL')),
  verification_intent TEXT NOT NULL CHECK (char_length(verification_intent) BETWEEN 1 AND 2000),
  acceptance_criteria TEXT[] NOT NULL CHECK (cardinality(acceptance_criteria) BETWEEN 1 AND 20),
  affected_components TEXT[] NOT NULL DEFAULT '{}',
  affected_apis       TEXT[] NOT NULL DEFAULT '{}',
  proposer_reasoning  TEXT NOT NULL CHECK (char_length(proposer_reasoning) BETWEEN 1 AND 1000),  -- why the Speculator raised it. NOT evidence
  to_confirm          TEXT NOT NULL CHECK (char_length(to_confirm) BETWEEN 1 AND 1000),          -- what evidence would confirm or refute it
  basis_fact_ids      TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(basis_fact_ids) <= 50),    -- facts that prompted it: context only, never citations
  critic_reason       TEXT CHECK (critic_reason IS NULL OR char_length(critic_reason) BETWEEN 1 AND 1500),   -- KEEP: why it deserves attention. DROP: why it was dropped
  critic_concern      TEXT NOT NULL DEFAULT '' CHECK (char_length(critic_concern) <= 800),                   -- the Critic's main doubt (may be empty)
  critic_checked      TEXT CHECK (critic_checked IS NULL OR char_length(critic_checked) BETWEEN 1 AND 800),  -- what the Critic looked at and what it found
  status              TEXT NOT NULL CHECK (status IN ('PROPOSED','SUBMITTED','DISMISSED','DROPPED')),
  dropped_by          TEXT CHECK (dropped_by IS NULL OR dropped_by IN ('CODE','CRITIC')),
  drop_reason         TEXT CHECK (drop_reason IS NULL OR char_length(drop_reason) BETWEEN 1 AND 1500),
  decided_by          TEXT,
  decided_at          TEXT,
  note                TEXT CHECK (note IS NULL OR char_length(note) BETWEEN 10 AND 2000),       -- the Author's note (submit) or reason (dismiss)
  obligation_id       TEXT REFERENCES obligations(id),
  created_at          TEXT NOT NULL,
  -- Dropped: a reason and who dropped it, together or not at all. A duplicate dropped by code never reached the Critic.
  CHECK ((status = 'DROPPED') = (drop_reason IS NOT NULL)),
  CHECK ((drop_reason IS NULL) = (dropped_by IS NULL)),
  -- Kept (and later decided) ideas always carry what the Critic said and what it checked; so does one the Critic dropped.
  CHECK (status = 'DROPPED' OR (critic_reason IS NOT NULL AND critic_checked IS NOT NULL)),
  CHECK (dropped_by IS DISTINCT FROM 'CRITIC' OR (critic_reason IS NOT NULL AND critic_checked IS NOT NULL)),
  -- Decided: who, when and why, and the obligation only for a submit.
  CHECK ((status = 'SUBMITTED') = (obligation_id IS NOT NULL)),
  CHECK ((status IN ('SUBMITTED','DISMISSED')) = (decided_by IS NOT NULL)),
  CHECK ((decided_by IS NULL) = (decided_at IS NULL) AND (decided_by IS NULL) = (note IS NULL))
);
CREATE INDEX IF NOT EXISTS speculated_by_evaluation ON speculated_obligations (evaluation_id);
CREATE UNIQUE INDEX IF NOT EXISTS speculated_one_per_obligation ON speculated_obligations (obligation_id) WHERE obligation_id IS NOT NULL;

CREATE OR REPLACE FUNCTION speculated_obligation_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'PROPOSED' THEN RAISE EXCEPTION 'SPECULATION_IS_FINAL'; END IF;
  IF NEW.id <> OLD.id OR NEW.evaluation_id <> OLD.evaluation_id OR NEW.title <> OLD.title OR NEW.statement <> OLD.statement
     OR NEW.category <> OLD.category OR NEW.suggested_severity <> OLD.suggested_severity OR NEW.verification_intent <> OLD.verification_intent
     OR NEW.acceptance_criteria <> OLD.acceptance_criteria OR NEW.affected_components <> OLD.affected_components
     OR NEW.affected_apis <> OLD.affected_apis OR NEW.proposer_reasoning <> OLD.proposer_reasoning OR NEW.to_confirm <> OLD.to_confirm
     OR NEW.basis_fact_ids <> OLD.basis_fact_ids OR NEW.critic_reason IS DISTINCT FROM OLD.critic_reason
     OR NEW.critic_concern <> OLD.critic_concern OR NEW.critic_checked IS DISTINCT FROM OLD.critic_checked
     OR NEW.dropped_by IS DISTINCT FROM OLD.dropped_by OR NEW.drop_reason IS DISTINCT FROM OLD.drop_reason OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'SPECULATION_CONTENT_IS_FIXED';
  END IF;
  IF NEW.status = 'DROPPED' THEN RAISE EXCEPTION 'SPECULATION_CANNOT_BE_DROPPED_LATER'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS speculated_obligations_keep ON speculated_obligations;
CREATE TRIGGER speculated_obligations_keep BEFORE UPDATE ON speculated_obligations FOR EACH ROW EXECUTE FUNCTION speculated_obligation_keep();

-- An obligation the Author submitted from a speculation is marked SPECULATED. It has no candidate and no facts of its own.
-- Version 5 declared the list as an unnamed CHECK on the column, so the constraint is found in the catalogue (the one that guards
-- only `origin`, not the sibling rule that ties GENERATED to its candidate) instead of being guessed by name.
-- Running this file again leaves exactly one such constraint.
DO $$
DECLARE existing TEXT;
BEGIN
  FOR existing IN
    SELECT c.conname FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'obligation_details'::regclass AND c.contype = 'c' AND array_length(c.conkey, 1) = 1 AND a.attname = 'origin'
  LOOP
    EXECUTE format('ALTER TABLE obligation_details DROP CONSTRAINT %I', existing);
  END LOOP;
END $$;

ALTER TABLE obligation_details ADD CONSTRAINT obligation_details_origin_check CHECK (origin IN ('GENERATED', 'MANUAL', 'SPECULATED'));
