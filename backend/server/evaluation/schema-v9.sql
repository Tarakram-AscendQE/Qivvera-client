-- Obligation-workflow add-on, version 9: which changed items an obligation says it is about
-- (spec/obligation-workflow/SPEC-obligation-quality.md, Q1 = B). Additive: one column on two tables. No existing row, grant or
-- earlier version's SQL changes.
--
-- `covers` holds NAMES (not labels) of changed routes, functions or tables that the Change Analyst saved for the same evaluation.
-- The backend checks every name against that saved answer before it stores one, so a name here says "the Writer pointed at this
-- item and the item exists", never that the change meets the obligation. A candidate that names nothing, and every row that
-- existed before this version, holds the empty list. A candidate's list is fixed once it is saved, like the rest of its content.
ALTER TABLE obligation_candidates ADD COLUMN IF NOT EXISTS covers TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(covers) <= 30);
ALTER TABLE obligation_details    ADD COLUMN IF NOT EXISTS covers TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(covers) <= 30);

CREATE OR REPLACE FUNCTION obligation_candidate_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'PROPOSED' THEN RAISE EXCEPTION 'CANDIDATE_IS_FINAL'; END IF;
  IF NEW.id <> OLD.id OR NEW.evaluation_id <> OLD.evaluation_id OR NEW.title <> OLD.title OR NEW.statement <> OLD.statement
     OR NEW.category <> OLD.category OR NEW.suggested_severity <> OLD.suggested_severity OR NEW.verification_intent <> OLD.verification_intent
     OR NEW.acceptance_criteria <> OLD.acceptance_criteria OR NEW.affected_components <> OLD.affected_components
     OR NEW.affected_apis <> OLD.affected_apis OR NEW.fact_ids <> OLD.fact_ids OR NEW.confidence <> OLD.confidence
     OR NEW.covers <> OLD.covers OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'CANDIDATE_CONTENT_IS_FIXED';
  END IF;
  RETURN NEW;
END $$;
