-- Obligation-workflow add-on, version 10: generations of obligations for one change at one commit (docs/obligation-generations.md).
-- Additive for rows: one column. The "one open evaluation per change" index of version 3 is replaced by two narrower ones.
--
-- A generation is an evaluation. A change at one commit can now hold several unfinished evaluations (earlier generations the
-- Author set aside, and one that is running), so what stays unique is:
--   - at most one ACTIVE unfinished evaluation per change: the one the Author edits and sends for review;
--   - at most one RUNNING evaluation per change: one run of the agents at a time.
-- Every existing unfinished evaluation was the only one of its change, so it becomes the active one (the column default).
-- There is no generation number column: the number shown is the evaluation's place among the change's evaluations at that
-- commit, in creation order, counted when read.
ALTER TABLE evaluations ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;

DROP INDEX IF EXISTS evaluations_one_open_per_change;
CREATE UNIQUE INDEX IF NOT EXISTS evaluations_one_active_per_change ON evaluations (change_id)
  WHERE is_active AND status NOT IN ('FROZEN','CANCELLED','SUPERSEDED');
CREATE UNIQUE INDEX IF NOT EXISTS evaluations_one_running_per_change ON evaluations (change_id)
  WHERE status IN ('QUEUED','INDEXING','ANALYSING');
