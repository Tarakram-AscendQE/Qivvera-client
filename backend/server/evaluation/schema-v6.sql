-- Obligation-workflow add-on, version 6: review notifications and the frozen obligation set (DATA-MODEL §5).
-- Conventions as before: ISO-8601 TEXT timestamps, JSON as TEXT checked by jsonb_typeof.

-- Who needs to act: a Policy Authority when obligations wait for review, a proposer when an authority asks a question,
-- Authors when a set is frozen. Each person reads only their own (the code filters by the signed-in account).
CREATE TABLE IF NOT EXISTS notifications (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES workspace_users(id),
  application_id TEXT NOT NULL REFERENCES applications(id),
  kind           TEXT NOT NULL CHECK (kind IN ('REVIEW_WAITING','CLARIFICATION_ASKED','CLARIFICATION_ANSWERED','SET_FROZEN')),
  ref            TEXT NOT NULL CHECK (char_length(ref) BETWEEN 1 AND 100),
  message        TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 500),
  created_at     TEXT NOT NULL,
  read_at        TEXT
);
CREATE INDEX IF NOT EXISTS notifications_by_user ON notifications (user_id, created_at DESC);

-- The frozen set: the decided obligations of one evaluation, for its PR's exact head commit, with the index versions
-- the agents read and a SHA-256 of the canonical body. Never changed or deleted once written (trigger below).
CREATE TABLE IF NOT EXISTS frozen_obligation_sets (
  id             TEXT PRIMARY KEY,
  evaluation_id  TEXT NOT NULL REFERENCES evaluations(id),
  version        INTEGER NOT NULL CHECK (version >= 1),
  change_id      TEXT NOT NULL REFERENCES changes(id),
  revision_id    TEXT NOT NULL REFERENCES change_revisions(id),
  head_sha       TEXT NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  index_versions TEXT NOT NULL CHECK (jsonb_typeof(index_versions::jsonb) = 'object'),
  body           TEXT NOT NULL CHECK (jsonb_typeof(body::jsonb) = 'object'),
  digest         TEXT NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  approved_by    TEXT NOT NULL CHECK (char_length(approved_by) BETWEEN 3 AND 320),
  rationale      TEXT NOT NULL CHECK (char_length(rationale) BETWEEN 10 AND 2000),
  approved_at    TEXT NOT NULL,
  UNIQUE (evaluation_id, version)
);

CREATE TABLE IF NOT EXISTS frozen_set_items (
  set_id             TEXT NOT NULL REFERENCES frozen_obligation_sets(id),
  obligation_id      TEXT NOT NULL REFERENCES obligations(id),
  obligation_version INTEGER NOT NULL CHECK (obligation_version >= 1),
  decision           TEXT NOT NULL CHECK (decision IN ('ACCEPTED','REJECTED')),
  decided_by         TEXT NOT NULL,
  decided_at         TEXT NOT NULL,
  PRIMARY KEY (set_id, obligation_id)
);

CREATE OR REPLACE FUNCTION frozen_set_is_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'FROZEN_SET_IS_FINAL';
END $$;
CREATE TRIGGER frozen_obligation_sets_final BEFORE UPDATE OR DELETE ON frozen_obligation_sets FOR EACH ROW EXECUTE FUNCTION frozen_set_is_final();
CREATE TRIGGER frozen_set_items_final BEFORE UPDATE OR DELETE ON frozen_set_items FOR EACH ROW EXECUTE FUNCTION frozen_set_is_final();
