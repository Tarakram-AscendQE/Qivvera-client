-- REVIEW TEMPLATE ONLY. Apply as the authorized owner after the obligation-workflow add-on, version 18.
-- Replace qivvera_web with the actual non-owner web runtime role; this creates no account.
-- Tenancy: apply once per tenant schema. Before the statements below, run for that tenant:
--   SET search_path = tenant_<slug>;  GRANT USAGE ON SCHEMA tenant_<slug> TO qivvera_web;
-- Kept beside the add-on (not in backend/ops/) because the schema-9 permission audit covers schema-9 tables only,
-- as for the PR-assurance add-on. test/evaluation-postgres.test.mjs applies it and checks every privilege.
REVOKE ALL ON evaluation_migrations, application_integrations, application_roles, store_bindings,
  ai_processing_consents, change_details, jira_import_previews, change_jira_imports, evaluations, evaluation_steps,
  evaluation_events, rag_scopes, rag_api_endpoints, rag_jira_stories, rag_jira_bugs, rag_jira_incidents, rag_xray_tests,
  index_cursors, index_runs, tool_calls, evidence_items, facts, fact_citations, obligation_candidates, validation_flags,
  obligation_details, obligation_facts, notifications, frozen_obligation_sets, frozen_set_items, speculated_obligations,
  policy_mapping_rounds, policy_mapping_policies, policy_mapping_proposals, policy_mapping_decisions, policy_mapping_items,
  suggested_policies, coverage_checks, coverage_items, verification_plans, verification_plan_approvals, verification_plan_findings,
  verification_runs, verification_evidence, verification_results, test_conflict_checks, test_conflicts, test_conflict_answers, application_start_steps,
  start_steps_proposals FROM qivvera_web;
GRANT SELECT ON evaluation_migrations TO qivvera_web;
-- Integrations: saved after the checks, replaced when the author updates a credential, marked FAILED/KEY_CHANGED.
-- Never deleted by the web runtime.
GRANT SELECT, INSERT ON application_integrations TO qivvera_web;
GRANT UPDATE (config, secret_ciphertext, key_id, status, check_result, checked_at, updated_by, updated_at)
  ON application_integrations TO qivvera_web;
-- Roles: the web runtime only adds the registrant's AUTHOR row. Grants to others and revokes are operator-only.
-- Row-level security makes the database enforce it, not only the application code: the web role may read every
-- row but insert only role AUTHOR with granted_by 'registration'. The owner (operator, migrations) is unaffected.
GRANT SELECT, INSERT ON application_roles TO qivvera_web;
ALTER TABLE application_roles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS application_roles_web_read ON application_roles;
CREATE POLICY application_roles_web_read ON application_roles FOR SELECT TO qivvera_web USING (true);
DROP POLICY IF EXISTS application_roles_web_registrant ON application_roles;
CREATE POLICY application_roles_web_registrant ON application_roles FOR INSERT TO qivvera_web
  WITH CHECK (role = 'AUTHOR' AND granted_by = 'registration');
-- Store bindings are operator configuration: read only.
GRANT SELECT ON store_bindings TO qivvera_web;
-- Consents: recorded, and withdrawn by timestamp. Never updated otherwise or deleted.
GRANT SELECT, INSERT ON ai_processing_consents TO qivvera_web;
GRANT UPDATE (withdrawn_by, withdrawn_at) ON ai_processing_consents TO qivvera_web;
-- Change capture: details and imports are written once with their change and never changed or deleted.
GRANT SELECT, INSERT ON change_details, change_jira_imports TO qivvera_web;
-- Previews: created, then consumed once (used_at). Expired, unused previews of the same person are cleaned up.
GRANT SELECT, INSERT, DELETE ON jira_import_previews TO qivvera_web;
GRANT UPDATE (used_at) ON jira_import_previews TO qivvera_web;
-- Evaluations: created, then only their progress changes (a trigger keeps identity fixed and final rows final).
GRANT SELECT, INSERT ON evaluations TO qivvera_web;
GRANT UPDATE (status, tokens_used, heartbeat_at, failure_code, updated_at, finished_at, superseded_by, is_active) ON evaluations TO qivvera_web;
-- Steps are recorded per attempt; events are append-only.
GRANT SELECT, INSERT ON evaluation_steps, evaluation_events TO qivvera_web;
GRANT UPDATE (status, output, tokens_in, tokens_out, tool_calls, failure_code, finished_at) ON evaluation_steps TO qivvera_web;
-- The assurance worker needs no privilege on these tables.
-- P-32: the agents service has no database login. The web runtime writes its records through the internal routes
-- (backend/server/evaluation/agents-store.mjs), with what the agents login had before and nothing more.
-- Indexing: runs are inserted, then only their outcome changes; cursors are upserted.
GRANT SELECT, INSERT ON index_runs TO qivvera_web;
GRANT UPDATE (status, to_version, items_added, items_updated, items_removed, failure_code, note, finished_at) ON index_runs TO qivvera_web;
GRANT SELECT, INSERT ON index_cursors TO qivvera_web;
GRANT UPDATE (cursor, updated_at) ON index_cursors TO qivvera_web;
-- The RAG collections (the vector type lives in the extensions schema). Row-level security applies to this role: every
-- read and write first scopes its own connection to the application (rag_scopes, by process id), inside the same
-- transaction. The web runtime also writes the read-only login's scope before each agent query, and removes it after.
GRANT USAGE ON SCHEMA extensions TO qivvera_web;
GRANT SELECT, INSERT, UPDATE, DELETE ON rag_api_endpoints, rag_jira_stories, rag_jira_bugs, rag_jira_incidents, rag_xray_tests TO qivvera_web;
GRANT SELECT, INSERT, DELETE ON rag_scopes TO qivvera_web;
GRANT UPDATE (application_id, evaluation_id, set_at) ON rag_scopes TO qivvera_web;
-- The evaluation's saved flow: read by the evaluation page and review, appended for the agents. Never changed or
-- deleted, except that a candidate may be dropped (with a reason) by the validate step, or published.
GRANT SELECT, INSERT ON tool_calls, evidence_items, facts, fact_citations, obligation_candidates, validation_flags TO qivvera_web;
-- Publishing: a valid candidate becomes a DRAFT obligation (today's code) with its details and facts, once.
GRANT UPDATE (status, obligation_id, drop_reason) ON obligation_candidates TO qivvera_web;
GRANT SELECT, INSERT ON obligation_details, obligation_facts TO qivvera_web;
-- Notifications: written by the review code, read and marked read by their owner. Never deleted.
GRANT SELECT, INSERT ON notifications TO qivvera_web;
GRANT UPDATE (read_at) ON notifications TO qivvera_web;
-- Frozen sets: written once by a Policy Authority's freeze; a trigger refuses any change or deletion as well.
GRANT SELECT, INSERT ON frozen_obligation_sets, frozen_set_items TO qivvera_web;
-- Speculated obligations (ideas with no evidence behind them): written once by the agents' save (kept, or dropped with who and why),
-- then only the Author's decision on a kept one is recorded, with the obligation a submit created. Never deleted. A trigger keeps the
-- content and the Critic's words fixed and every final row final as well.
GRANT SELECT, INSERT ON speculated_obligations TO qivvera_web;
GRANT UPDATE (status, obligation_id, decided_by, decided_at, note) ON speculated_obligations TO qivvera_web;
-- Policy mapping (version 11): a round is created, then only its progress is recorded (a trigger keeps its identity fixed,
-- its status moving forward, its commit written once and an ended round final). Every other row is written once, while its
-- round is open, and never changed or deleted (triggers refuse it as well).
GRANT SELECT, INSERT ON policy_mapping_rounds TO qivvera_web;
GRANT UPDATE (status, policies_commit, model, note, failure_code, failure_message, submitted_by, submitted_at, submit_request_key, finished_at)
  ON policy_mapping_rounds TO qivvera_web;
GRANT SELECT, INSERT ON policy_mapping_policies, policy_mapping_proposals, policy_mapping_decisions, policy_mapping_items,
  suggested_policies TO qivvera_web;
-- Test coverage (version 13): a check is created, then only its end is recorded; items are written once. Triggers refuse the rest.
GRANT SELECT, INSERT ON coverage_checks, coverage_items TO qivvera_web;
GRANT UPDATE (status, automation_commit, automation_tests, model, note, failure_code, failure_message, finished_at, test_list) ON coverage_checks TO qivvera_web;
-- Verification plans (version 14): each version, its approval and what GitHub showed are written once. Triggers refuse the rest.
GRANT SELECT, INSERT ON verification_plans, verification_plan_approvals, verification_plan_findings TO qivvera_web;
-- Verification runs (version 15): the web server creates a run, notes that somebody cancelled it, and ends one that no worker holds. It cannot
-- save evidence or touch what is the worker's (worker, lease, images, log): only the execution worker's own login can (execution-permissions.sql).
GRANT SELECT, INSERT ON verification_runs TO qivvera_web;
GRANT SELECT ON verification_evidence TO qivvera_web;
GRANT UPDATE (status, step, cancel_requested_by, cancel_requested_at, failure_code, failure_message, finished_at) ON verification_runs TO qivvera_web;
-- An application's start steps (version 18) are written once, when an Author approves them.
GRANT SELECT, INSERT ON application_start_steps TO qivvera_web;
-- What the Execution Agent proposes for them: asked, then only its end is recorded. Triggers refuse the rest.
GRANT SELECT, INSERT ON start_steps_proposals TO qivvera_web;
GRANT UPDATE (status, automation_commit, steps, explanation, sources, unsure, failure_code, failure_message, finished_at) ON start_steps_proposals TO qivvera_web;
-- Verification results (version 16): written once, when a run ends. Triggers refuse the rest.
GRANT SELECT, INSERT ON verification_results TO qivvera_web;
-- A test that disagrees with its obligation (version 17): a conflict check is created, then only its end is recorded; what was found and
-- each answer are written once. Triggers refuse the rest.
GRANT SELECT, INSERT ON test_conflict_checks, test_conflicts, test_conflict_answers TO qivvera_web;
GRANT UPDATE (status, found, failure_code, failure_message, finished_at) ON test_conflict_checks TO qivvera_web;
