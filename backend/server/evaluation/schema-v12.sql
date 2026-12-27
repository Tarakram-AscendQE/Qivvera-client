-- Evaluation add-on version 12 (spec/verification-workflow/SPEC-test-sources.md): the automation repository is an index
-- source. Only the two checks of allowed targets change; no rows change.
ALTER TABLE index_cursors DROP CONSTRAINT index_cursors_target_check;
ALTER TABLE index_cursors ADD CONSTRAINT index_cursors_target_check
  CHECK (target IN ('CODE_GRAPH','POLICY_GRAPH','API_DOCS','JIRA','XRAY','AUTOMATION_GRAPH'));
ALTER TABLE index_runs DROP CONSTRAINT index_runs_target_check;
ALTER TABLE index_runs ADD CONSTRAINT index_runs_target_check
  CHECK (target IN ('CODE_GRAPH','POLICY_GRAPH','API_DOCS','JIRA','XRAY','AUTOMATION_GRAPH'));
