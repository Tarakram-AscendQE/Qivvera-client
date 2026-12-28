-- REVIEW TEMPLATE ONLY. The database login of the execution worker (backend/scripts/execution-worker.mjs). Apply as the authorized owner after
-- the obligation-workflow add-on, version 18. Replace qivvera_execution with the actual non-owner role; this creates no account.
-- Tenancy: apply once per tenant schema. Before the statements below, run for that tenant:
--   SET search_path = tenant_<slug>;  GRANT USAGE ON SCHEMA tenant_<slug> TO qivvera_execution;
-- and once per database: GRANT USAGE ON SCHEMA platform TO qivvera_execution; GRANT SELECT ON platform.tenants, platform.platform_migrations TO qivvera_execution;
-- test/run-queue.test.mjs runs the worker's whole path with exactly these rights.
--
-- It can read what a run and its result need, take a waiting run, and store its evidence, result and notices. It cannot start a run, change a
-- plan or an obligation, answer a question, or read sessions, evidence texts or model keys' consents.
GRANT SELECT ON evaluation_migrations, frozen_obligation_sets, application_integrations, application_start_steps, application_roles,
  verification_plans, verification_plan_approvals, verification_runs, verification_evidence, verification_results, test_conflicts, test_conflict_answers TO qivvera_execution;
GRANT SELECT (id, application_id, pull_number) ON evaluations TO qivvera_execution;
GRANT SELECT (id, email, status) ON workspace_users TO qivvera_execution;
GRANT UPDATE (status, step, worker_id, claimed_at, lease_hash, lease_until, images, log, failure_code, failure_message, finished_at) ON verification_runs TO qivvera_execution;
GRANT INSERT ON verification_evidence, verification_results, notifications TO qivvera_execution;
