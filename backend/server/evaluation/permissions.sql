-- REVIEW TEMPLATE ONLY. Apply as the authorized owner after the obligation-workflow add-on, version 2.
-- Replace qivvera_web with the actual non-owner web runtime role; this creates no account.
-- Tenancy: apply once per tenant schema. Before the statements below, run for that tenant:
--   SET search_path = tenant_<slug>;  GRANT USAGE ON SCHEMA tenant_<slug> TO qivvera_web;
-- Kept beside the add-on (not in backend/ops/) because the schema-9 permission audit covers schema-9 tables only,
-- as for the PR-assurance add-on. test/evaluation-postgres.test.mjs applies it and checks every privilege.
REVOKE ALL ON evaluation_migrations, application_integrations, application_roles, store_bindings,
  ai_processing_consents, change_details, jira_import_previews, change_jira_imports FROM qivvera_web;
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
-- The assurance worker needs no privilege on these tables.
