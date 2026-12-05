-- REVIEW TEMPLATE ONLY. Apply as the authorized owner after the obligation-workflow add-on, version 1.
-- Replace qivvera_web with the actual non-owner web runtime role; this creates no account.
-- Tenancy: apply once per tenant schema. Before the statements below, run for that tenant:
--   SET search_path = tenant_<slug>;  GRANT USAGE ON SCHEMA tenant_<slug> TO qivvera_web;
-- Kept beside the add-on (not in backend/ops/) because the schema-9 permission audit covers schema-9 tables only,
-- as for the PR-assurance add-on. test/evaluation-postgres.test.mjs applies it and checks every privilege.
REVOKE ALL ON evaluation_migrations, application_integrations, application_roles, store_bindings,
  ai_processing_consents FROM qivvera_web;
GRANT SELECT ON evaluation_migrations TO qivvera_web;
-- Integrations: saved after the checks, replaced when the author updates a credential, marked FAILED/KEY_CHANGED.
-- Never deleted by the web runtime.
GRANT SELECT, INSERT ON application_integrations TO qivvera_web;
GRANT UPDATE (config, secret_ciphertext, key_id, status, check_result, checked_at, updated_by, updated_at)
  ON application_integrations TO qivvera_web;
-- Roles: the web runtime only adds the registrant's AUTHOR row. Grants to others and revokes are operator-only.
GRANT SELECT, INSERT ON application_roles TO qivvera_web;
-- Store bindings are operator configuration: read only.
GRANT SELECT ON store_bindings TO qivvera_web;
-- Consents: recorded, and withdrawn by timestamp. Never updated otherwise or deleted.
GRANT SELECT, INSERT ON ai_processing_consents TO qivvera_web;
GRANT UPDATE (withdrawn_by, withdrawn_at) ON ai_processing_consents TO qivvera_web;
-- The assurance worker needs no privilege on these tables.
