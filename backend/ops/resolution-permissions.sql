-- Review template, not an automatic role-creation script. Apply with the authorized database owner.
-- Replace qivvera_web with the approved non-owner web-runtime role. Preserve existing grants.
-- Tenancy: apply once per tenant schema (platform-permissions.sql once per database). Before the statements
-- below, run for that tenant:  SET search_path = tenant_<slug>;  GRANT USAGE ON SCHEMA tenant_<slug> TO qivvera_web;
GRANT SELECT, INSERT ON resolution_items,resolution_challenges TO qivvera_web;
-- UPDATE only on the columns the workflow changes (the permission audit's policy). Revoking the table-level
-- right first also clears a table-wide UPDATE granted by an earlier version of this template.
REVOKE UPDATE ON resolution_items,resolution_challenges FROM qivvera_web;
GRANT UPDATE (assigned_to,action_plan,external_reference,status,version,correction_revision_id,correction_obligation_id,
  correction_note,correction_proposed_by,correction_proposed_at,correction_run_floor,linked_run_id,verification_snapshot,
  verified_by,verified_at,updated_at) ON resolution_items TO qivvera_web;
GRANT UPDATE (state,response,responded_by,response_reason,independent_actor,responded_at) ON resolution_challenges TO qivvera_web;
GRANT SELECT, INSERT ON resolution_history TO qivvera_web;
-- This workflow never needs evidence writes, history updates/deletes, or a waiver operation.
REVOKE INSERT, UPDATE, DELETE ON assurance_evidence FROM qivvera_web;
REVOKE UPDATE, DELETE ON resolution_history FROM qivvera_web;
-- Existing workflow privileges include locking changes for an atomic resolution decision.
-- The verifier worker needs no resolution-table writes. Do not grant them incidentally.
-- These statements do not prove least privilege: audit inherited grants/owner privileges separately.
