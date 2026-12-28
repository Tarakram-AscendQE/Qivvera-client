-- REVIEW TEMPLATE ONLY. Apply as the authorized owner after the obligation-workflow add-on, version 11.
-- One login, created by the operator (this template creates no account):
--   qivvera_rag_reader  the read-only login for agent-written SQL (P-23), one per tenant. The backend runs the agents'
--                       queries with it (P-32): it reads the RAG collections only, and row-level security limits it to
--                       the application its connection is scoped to (P-29). Its password is kept encrypted in the
--                       tenant's store binding (`npm run stores -- bind-vector`) and never leaves the backend.
-- The agents service has no database login (P-32): the backend's runtime role (permissions.sql) writes the agents'
-- records and every scope, its own and the reader's.
-- Replace the name with the actual role. Tenancy: apply once per tenant schema, after running for that tenant:
--   SET search_path = tenant_<slug>;
--   GRANT USAGE ON SCHEMA tenant_<slug> TO qivvera_rag_reader;
-- Never make qivvera_rag_reader a member of another role, or another role's login a member of it: SET ROLE (and
-- set_config('role', ...)) would then let agent SQL change its identity. Never grant it anything in another tenant.
-- Kept beside the add-on, as permissions.sql is. test/indexing-postgres.test.mjs applies it and checks it.
GRANT USAGE ON SCHEMA extensions TO qivvera_rag_reader;
REVOKE ALL ON rag_scopes, rag_api_endpoints, rag_jira_stories, rag_jira_bugs, rag_jira_incidents, rag_xray_tests,
  index_cursors, index_runs, evaluations, evaluation_steps, evaluation_events, tool_calls, evidence_items, facts, fact_citations,
  obligation_candidates, validation_flags, obligation_details, obligation_facts, notifications, frozen_obligation_sets, frozen_set_items,
  speculated_obligations, policy_mapping_rounds, policy_mapping_policies, policy_mapping_proposals, policy_mapping_decisions,
  policy_mapping_items, suggested_policies, coverage_checks, coverage_items,
  verification_plans, verification_plan_approvals, verification_plan_findings, verification_runs, verification_evidence,
  verification_results, test_conflict_checks, test_conflicts, test_conflict_answers, application_start_steps, start_steps_proposals FROM qivvera_rag_reader;
-- Read scopes: written only by the backend. The reader may read them, because its row-level security policies look
-- up its own connection's scope with its own privileges.
GRANT SELECT ON rag_scopes TO qivvera_rag_reader;
-- Collections: written by the backend for the agents' indexing, read by agent-written SQL. Row-level security applies.
GRANT SELECT ON rag_api_endpoints, rag_jira_stories, rag_jira_bugs, rag_jira_incidents, rag_xray_tests TO qivvera_rag_reader;
