-- REVIEW TEMPLATE ONLY. Run as the authorized database owner after schema 5.
-- Replace qivvera_web with the existing non-owner runtime role. This does not create users.
-- Tenancy: apply once per tenant schema (platform-permissions.sql once per database). Before the statements
-- below, run for that tenant:  SET search_path = tenant_<slug>;  GRANT USAGE ON SCHEMA tenant_<slug> TO qivvera_web;
GRANT SELECT ON source_previews, source_imports, source_backoff TO qivvera_web;
GRANT INSERT, DELETE ON source_previews TO qivvera_web;
GRANT INSERT ON source_imports TO qivvera_web;
GRANT INSERT ON source_backoff TO qivvera_web;
-- UPDATE only on the columns intake changes (the permission audit's policy). Revoking the table-level right
-- first also clears a table-wide UPDATE granted by an earlier version of this template.
REVOKE UPDATE ON source_previews, source_backoff FROM qivvera_web;
GRANT UPDATE (import_id, request_digest) ON source_previews TO qivvera_web;
GRANT UPDATE (retry_after) ON source_backoff TO qivvera_web;
-- Existing workflow write permissions remain needed for atomic import of changes/revisions/candidates.
-- DO NOT grant UPDATE or DELETE on source_imports, evidence, review history or resolution history.
-- Worker needs no source-intake-table writes. Verify inherited grants and owner privileges separately.
