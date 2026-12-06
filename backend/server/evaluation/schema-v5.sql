-- Obligation-workflow add-on, version 5: the evaluation's saved flow (spec §3-§4, DATA-MODEL §4-§5).
-- Every tool call, every piece of evidence an agent saw (with the exact text), every fact and quote, every candidate
-- obligation and validation flag; then, per published obligation, where it came from. Append-only except where noted.
-- Conventions as before: ISO-8601 TEXT timestamps, JSON as TEXT checked by jsonb_typeof.

-- Every tool call an agent made (at most 50 per step attempt, P-24): what it asked (never credentials) and how it ended.
CREATE TABLE IF NOT EXISTS tool_calls (
  id            TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL REFERENCES evaluations(id),
  step_key      TEXT NOT NULL CHECK (step_key ~ '^[a-z]+(\.[a-z_]+)*$'),
  attempt       INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 3),
  seq           INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 51),
  tool          TEXT NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_.]{1,60}$'),
  args          TEXT NOT NULL CHECK (jsonb_typeof(args::jsonb) = 'object' AND length(args) <= 20000),
  status        TEXT NOT NULL CHECK (status IN ('OK','ERROR','REFUSED','LIMIT')),
  evidence_ids  TEXT[] NOT NULL DEFAULT '{}',
  error_code    TEXT CHECK (error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_]{1,79}$'),
  duration_ms   INTEGER NOT NULL CHECK (duration_ms >= 0),
  at            TEXT NOT NULL,
  UNIQUE (evaluation_id, step_key, attempt, seq)
);

-- The evidence ledger: each distinct tool result, with the exact text the agent saw, labelled E1, E2 … per evaluation.
-- Because the text is copied here, later re-indexing never breaks an old evaluation's traceability.
CREATE TABLE IF NOT EXISTS evidence_items (
  id             TEXT PRIMARY KEY,
  evaluation_id  TEXT NOT NULL REFERENCES evaluations(id),
  label          TEXT NOT NULL CHECK (label ~ '^E[1-9][0-9]{0,5}$'),
  kind           TEXT NOT NULL CHECK (kind IN ('PR_DIFF','CODE_FILE','CODE_SEARCH','GRAPH_RESULT','RAG_RESULT','JIRA_ISSUE','JIRA_SEARCH','XRAY_TEST')),
  external_ref   TEXT NOT NULL CHECK (char_length(external_ref) BETWEEN 1 AND 500),
  source_version TEXT NOT NULL CHECK (char_length(source_version) BETWEEN 1 AND 200),
  url            TEXT CHECK (url IS NULL OR url ~ '^https://'),
  title          TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 500),
  content        TEXT NOT NULL CHECK (char_length(content) <= 60000),
  content_digest TEXT NOT NULL CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  first_seen_at  TEXT NOT NULL,
  UNIQUE (evaluation_id, label),
  UNIQUE (evaluation_id, kind, external_ref, source_version, content_digest)
);

-- What a lens agent found. A fact is kept only when every quote it cites is found exactly in the cited item.
CREATE TABLE IF NOT EXISTS facts (
  id            TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL REFERENCES evaluations(id),
  step_key      TEXT NOT NULL CHECK (step_key ~ '^[a-z]+(\.[a-z_]+)*$'),
  statement     TEXT NOT NULL CHECK (char_length(statement) BETWEEN 1 AND 2000),
  kind          TEXT NOT NULL CHECK (kind IN ('REQUIREMENT','CONSTRAINT','RISK','BEHAVIOUR','COVERAGE_GAP','CONFLICT')),
  confidence    NUMERIC(3,2) NOT NULL CHECK (confidence BETWEEN 0 AND 1),   -- a suggestion only
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS facts_by_evaluation ON facts (evaluation_id);

CREATE TABLE IF NOT EXISTS fact_citations (
  fact_id          TEXT NOT NULL REFERENCES facts(id),
  evidence_item_id TEXT NOT NULL REFERENCES evidence_items(id),
  quote            TEXT NOT NULL CHECK (char_length(quote) BETWEEN 1 AND 2000),
  PRIMARY KEY (fact_id, evidence_item_id, quote)
);

-- What the Obligation Writer proposed. The backend publishes valid ones as DRAFT obligations through today's
-- obligation code; the agents service only drops invalid ones (with a reason). Final once dropped or published.
CREATE TABLE IF NOT EXISTS obligation_candidates (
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
  fact_ids            TEXT[] NOT NULL CHECK (cardinality(fact_ids) BETWEEN 1 AND 50),
  confidence          NUMERIC(3,2) NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  status              TEXT NOT NULL CHECK (status IN ('PROPOSED','DROPPED','PUBLISHED')),
  drop_reason         TEXT CHECK (drop_reason IS NULL OR char_length(drop_reason) <= 1000),
  obligation_id       TEXT REFERENCES obligations(id),
  created_at          TEXT NOT NULL,
  CHECK ((status = 'DROPPED') = (drop_reason IS NOT NULL)),
  CHECK ((status = 'PUBLISHED') = (obligation_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS candidates_by_evaluation ON obligation_candidates (evaluation_id);
CREATE UNIQUE INDEX IF NOT EXISTS candidates_one_per_obligation ON obligation_candidates (obligation_id) WHERE obligation_id IS NOT NULL;

CREATE OR REPLACE FUNCTION obligation_candidate_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'PROPOSED' THEN RAISE EXCEPTION 'CANDIDATE_IS_FINAL'; END IF;
  IF NEW.id <> OLD.id OR NEW.evaluation_id <> OLD.evaluation_id OR NEW.title <> OLD.title OR NEW.statement <> OLD.statement
     OR NEW.category <> OLD.category OR NEW.suggested_severity <> OLD.suggested_severity OR NEW.verification_intent <> OLD.verification_intent
     OR NEW.acceptance_criteria <> OLD.acceptance_criteria OR NEW.affected_components <> OLD.affected_components
     OR NEW.affected_apis <> OLD.affected_apis OR NEW.fact_ids <> OLD.fact_ids OR NEW.confidence <> OLD.confidence OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'CANDIDATE_CONTENT_IS_FIXED';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS obligation_candidates_keep ON obligation_candidates;
CREATE TRIGGER obligation_candidates_keep BEFORE UPDATE ON obligation_candidates FOR EACH ROW EXECUTE FUNCTION obligation_candidate_keep();

-- What validation found: by code (exact quotes, unknown facts, duplicates) or by the Critic agent.
CREATE TABLE IF NOT EXISTS validation_flags (
  id            TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL REFERENCES evaluations(id),
  candidate_id  TEXT REFERENCES obligation_candidates(id),
  fact_id       TEXT REFERENCES facts(id),
  kind          TEXT NOT NULL CHECK (kind IN ('DUPLICATE','VAGUE','NOT_ATOMIC','UNCOVERED_FACT','CONFLICT','QUESTION','DROPPED_CITATION','UNKNOWN_FACT')),
  detail        TEXT NOT NULL CHECK (char_length(detail) BETWEEN 1 AND 2000),
  raised_by     TEXT NOT NULL CHECK (raised_by IN ('CODE','CRITIC')),
  created_at    TEXT NOT NULL
);

-- Per obligation created by the workflow (or added by hand in review): what a reviewer needs beyond today's columns.
-- obligations.criticality stays the authority's; the agents' severity is only a suggestion here.
CREATE TABLE IF NOT EXISTS obligation_details (
  obligation_id       TEXT PRIMARY KEY REFERENCES obligations(id),
  evaluation_id       TEXT NOT NULL REFERENCES evaluations(id),
  title               TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  category            TEXT NOT NULL CHECK (char_length(category) BETWEEN 1 AND 100),
  suggested_severity  TEXT CHECK (suggested_severity IS NULL OR suggested_severity IN ('LOW','MEDIUM','HIGH','CRITICAL')),
  verification_intent TEXT NOT NULL CHECK (char_length(verification_intent) BETWEEN 1 AND 2000),
  acceptance_criteria TEXT[] NOT NULL,
  affected_components TEXT[] NOT NULL DEFAULT '{}',
  affected_apis       TEXT[] NOT NULL DEFAULT '{}',
  origin              TEXT NOT NULL CHECK (origin IN ('GENERATED','MANUAL')),
  candidate_id        TEXT REFERENCES obligation_candidates(id),
  created_at          TEXT NOT NULL,
  CHECK ((origin = 'GENERATED') = (candidate_id IS NOT NULL))
);

-- The facts behind each obligation version.
CREATE TABLE IF NOT EXISTS obligation_facts (
  obligation_id      TEXT NOT NULL REFERENCES obligations(id),
  obligation_version INTEGER NOT NULL CHECK (obligation_version >= 1),
  fact_id            TEXT NOT NULL REFERENCES facts(id),
  PRIMARY KEY (obligation_id, obligation_version, fact_id)
);
