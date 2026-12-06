-- REVIEW TEMPLATE ONLY. Apply as the authorized owner after the obligation-workflow add-on, version 6.
-- Two logins, created by the operator (this template creates no account):
--   qivvera_agents      the agents service's own login. It writes index records and RAG rows, sets read scopes and
--                       records evaluation progress. It never reads credentials, roles, sessions or obligations.
--   qivvera_rag_reader  the read-only login for agent-written SQL (P-23), one per tenant. It reads the RAG
--                       collections only, and row-level security limits it to the application its connection is
--                       scoped to (P-29).
-- Replace both names with the actual roles. Tenancy: apply once per tenant schema, after running for that tenant:
--   SET search_path = tenant_<slug>;
--   GRANT USAGE ON SCHEMA tenant_<slug> TO qivvera_agents, qivvera_rag_reader;
-- Never make qivvera_rag_reader a member of another role, or another role's login a member of it: SET ROLE (and
-- set_config('role', ...)) would then let agent SQL change its identity. Never grant it anything in another tenant.
-- Kept beside the add-on, as permissions.sql is. test/indexing-postgres.test.mjs applies it and checks it.
GRANT USAGE ON SCHEMA extensions TO qivvera_agents, qivvera_rag_reader;
-- The tenant guard reads the platform registry (agents only, only the columns it checks).
GRANT USAGE ON SCHEMA platform TO qivvera_agents;
GRANT SELECT (slug, schema_name, status, provisioning) ON platform.tenants TO qivvera_agents;
REVOKE ALL ON rag_scopes, rag_api_endpoints, rag_jira_stories, rag_jira_bugs, rag_jira_incidents, rag_xray_tests,
  index_cursors, index_runs, evaluations, evaluation_steps, evaluation_events, tool_calls, evidence_items, facts, fact_citations,
  obligation_candidates, validation_flags, obligation_details, obligation_facts, notifications, frozen_obligation_sets, frozen_set_items
  FROM qivvera_agents, qivvera_rag_reader;
-- Read scopes: written only by the agents service. The reader may read them, because its row-level security
-- policies look up its own connection's scope with its own privileges.
GRANT SELECT, INSERT, UPDATE, DELETE ON rag_scopes TO qivvera_agents;
GRANT SELECT ON rag_scopes TO qivvera_rag_reader;
-- Collections: indexed by the agents service, read by agent-written SQL. Row-level security applies to both.
GRANT SELECT, INSERT, UPDATE, DELETE ON rag_api_endpoints, rag_jira_stories, rag_jira_bugs, rag_jira_incidents,
  rag_xray_tests TO qivvera_agents;
GRANT SELECT ON rag_api_endpoints, rag_jira_stories, rag_jira_bugs, rag_jira_incidents, rag_xray_tests TO qivvera_rag_reader;
-- Index records: cursors are upserted; runs are inserted, then only their outcome changes.
GRANT SELECT, INSERT, UPDATE ON index_cursors TO qivvera_agents;
GRANT SELECT, INSERT ON index_runs TO qivvera_agents;
GRANT UPDATE (status, to_version, items_added, items_updated, items_removed, failure_code, note, finished_at)
  ON index_runs TO qivvera_agents;
-- Evaluation progress: status, heartbeat and tokens; steps per attempt; append-only events.
GRANT SELECT ON evaluations TO qivvera_agents;
GRANT UPDATE (status, tokens_used, heartbeat_at, failure_code, updated_at, finished_at) ON evaluations TO qivvera_agents;
GRANT SELECT, INSERT ON evaluation_steps, evaluation_events TO qivvera_agents;
GRANT UPDATE (status, output, tokens_in, tokens_out, tool_calls, failure_code, finished_at) ON evaluation_steps TO qivvera_agents;
-- The saved flow: append-only. The agents service may only drop a candidate (with a reason); publishing, obligation
-- details and obligation facts belong to the backend. Nothing here for the reader login.
GRANT SELECT, INSERT ON tool_calls, evidence_items, facts, fact_citations, validation_flags, obligation_candidates TO qivvera_agents;
GRANT UPDATE (status, drop_reason) ON obligation_candidates TO qivvera_agents;
