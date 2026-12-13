# Rules block for the new project's CLAUDE.md

Paste the block below into `CLAUDE.md` at the root of the new repository. The kickoff prompt is read only once. `CLAUDE.md` is loaded in every session, so these rules keep applying after the first conversation ends.

---

```markdown
## Platform architecture (from docs/blueprint/BLUEPRINT.md)

- Three services: `frontend/` (Next.js), `backend/` (Node/Express/TS API), `agents/` (Python FastAPI + LangGraph).
  The browser calls only the backend. The agents service is reached only by the backend, with a service token.
- Tenancy: platform schema plus one Postgres schema per tenant. Hierarchy Platform → Tenant → Org → Project.
  Roles: platform_admin, tenant_admin, co_tenant_admin, org_admin, org_member, project_admin, project_member, project_viewer.
- Schema changes go in numbered migrations (`migrations/platform/`, `migrations/tenant/`) and the runner applies them
  to every tenant. Never edit a tenant schema by hand or with a one-off script.
- Read `docs/blueprint/BLUEPRINT.md` before changing auth, tenancy, the agents contract or deployment.
  Plan and decisions: `docs/blueprint/PLAN.md`.

### Never
- Read the tenant schema or tenant id from `req.body`, `req.query` or `req.params`. Use `req.auth` (from the verified token).
- Put a schema name into SQL without the identifier check and the known-tenant lookup.
- Use a user, project or org id in a cache key, socket room, job or log line without its schema.
- Let service-to-service auth succeed when its token is unset.
- Log, checkpoint or return LLM keys or integration secrets, or put any secret in a `NEXT_PUBLIC_*` variable.
- Write a project's LLM key to `os.environ` in the agents service. Use the request-scoped contextvar.
- Give different login errors for an unknown email and a wrong password.

### Always
- New routes: `authenticate` → scope guard (`requireTenantRole` / `requireOrgRole` / `requireProjectRole`) → handler,
  plus a cross-tenant negative test.
- Role checks go through `can()` in `backend/src/auth/access.ts`. Don't write ad-hoc role checks in handlers.
- Invalidate the cached access map whenever an assignment, user status or org/project status changes.
```
