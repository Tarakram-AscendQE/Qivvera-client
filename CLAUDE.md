# Qivvera: Claude Code instructions

@AGENTS.md

## Platform work (docs/blueprint/)

We are adding a platform layer modelled on myDiya-AI: multi-tenancy with a Platform → Tenant → Org → Project hierarchy, roles at each scope, and a separate Python agents service. Specification: `docs/blueprint/BLUEPRINT.md`. Plan and recorded decisions: `docs/blueprint/PLAN.md`.

- `/home/ascendqe-008/Desktop/myDiya-AI` is read-only reference material. Never edit it, run its scripts, or read its `.env` files or SQL dumps.
- `AGENTS.md` rules apply to every existing feature. Where the blueprint conflicts with `AGENTS.md` (hosting, stack, roles), stop and ask. Don't choose on your own.
- Keep Qivvera's stack unless `PLAN.md` records a decision to change it: React 19 + Vite with hash routes, Express 5 with one endpoint per file, numbered migrations with checksums, database sessions with CSRF, scrypt password hashes.
- Tenant identity comes from the server-side session only, never from a request body, query or params. Every new route gets a cross-tenant negative test.
- Every id that could repeat across tenants travels with its tenant: cache keys, rooms, jobs, logs.
- Service-to-service auth fails closed. LLM keys and other secrets never go into logs, checkpoints, API responses or browser code. The agents service keeps a project's key in request scope and never writes it to `os.environ`.
