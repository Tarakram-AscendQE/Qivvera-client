# Qivvera kickoff prompt

Use this one for Qivvera-client instead of the generic `KICKOFF_PROMPT.md`. The generic prompt assumes a Next.js + AWS project. Qivvera is React/Vite + Express 5 on Vercel + Neon, and its `AGENTS.md` sets its direction.

Open a **new** Claude Code session in `/home/ascendqe-008/Desktop/Qivvera-client` and paste everything below the line.

---

We're adding a platform layer to Qivvera, modelled on another product of ours, myDiya-AI. Before anything else, read: `CLAUDE.md`, `AGENTS.md`, `docs/blueprint/BLUEPRINT.md` (all of it), `README.md`, `docs/accounts.md`, `docs/decisions.md`, `tasks/plan.md`.

**Reference code:** `/home/ascendqe-008/Desktop/myDiya-AI` is added to this session as a read-only extra directory. `BLUEPRINT.md` §14 lists the files worth opening. Never edit anything there, run its scripts or read its `.env` files or SQL dumps. Where the blueprint's "Build" differs from myDiya's "Reference", follow Build. Never reproduce anything in §13.

## What we want in Qivvera

1. **Multi-tenancy** with myDiya's hierarchy: Platform → Tenant → Org → Project, roles at each scope, tenant onboarding by a platform admin, and invitations down the hierarchy (BLUEPRINT §3, §6).
2. **Authentication and authorization** for that hierarchy (BLUEPRINT §4, §5).
3. **A third service:** a Python FastAPI + LangGraph agents service, joined to the backend by myDiya's contract (BLUEPRINT §7, §8).
4. **Hosting** modelled on myDiya's AWS setup (BLUEPRINT §11). This is still an open decision; see (b) below.

## What Qivvera already has: build around it

Don't replace any of this unless `PLAN.md` records my decision to:

- React 19 + Vite frontend, typed hash routes, strict CSP, served by the Node server and Vercel. **Do not move to Next.js.**
- Express 5 backend: one endpoint per file, every route listed in `backend/api/routes.ts`, the pipeline order in `backend/api/app.ts`.
- PostgreSQL 17 only, with numbered migrations and a checksum ledger. Published migration, profile and verifier bytes never change. `backend/server`, `backend/verifiers` and `backend/migrations` stay siblings.
- Named accounts: scrypt hashes, sessions stored in the database behind an HttpOnly cookie, a CSRF token, the same answer for an unknown email and a wrong password, sign-out on any role or password change, no default accounts. This is already stronger than myDiya's JWT model (BLUEPRINT §13). **Keep this mechanism and add tenant scope to it.** Do not port myDiya's JWTs.
- Domain roles `AUTHOR`, `POLICY_AUTHORITY` and `VIEWER`, with proposer/reviewer separation. This is a product invariant.
- The separate assurance worker, the PR-assurance feature, and AI drafting behind feature flags.
- Live data in the hosted Neon database.

## Conflicts you must raise, not settle yourself

a. **Direction.** `AGENTS.md` says "Preserve the working Vercel/PostgreSQL direction; do not rebuild the product." Tenancy, an agents service and possibly AWS change that direction. I will agree it with the product owner and update `AGENTS.md`. Until I tell you that's done, plan only.

b. **Hosting.** Vercel functions cannot hold websockets or long agent runs. Compare these options and give the trade-offs, including cost and what changes for the existing Vercel deployment:
   1. Everything on AWS like myDiya. The backend runs as a container on ECS (Qivvera's `Dockerfile` already starts the server). The frontend goes on S3 + CloudFront or Amplify. Postgres moves to RDS, or stays on Neon.
   2. Frontend and backend stay on Vercel + Neon, and only the agents service runs on AWS ECS. Progress then reaches the browser by polling (Qivvera already polls about every 2 s) or by SSE instead of socket.io.

c. **Tenant isolation.** Compare these two, check them against the code, and recommend one:
   1. Schema per tenant. Qivvera's current tables could become each tenant's schema unchanged, with migrations run per schema. Check how the migration ledger, checksums and verifier digests behave, and how `search_path` can be set safely with the `pg` pool and Neon's pooler.
   2. One shared schema with `tenant_id` on every table and row-level security, added by additive migrations.

d. **Where Qivvera's domain sits in the hierarchy.** Is a Project the same thing as an application? Do `AUTHOR`, `POLICY_AUTHORITY` and `VIEWER` become project-level roles beside `project_admin`, `project_member` and `project_viewer`, or replace them? How does proposer/reviewer separation hold? For example, a tenant admin must not become a Policy Authority by inheritance.

e. **Existing data.** How the current single-workspace database (Neon) becomes tenant #1 without losing or rewriting evidence, history or published bytes, and how a deployment upgrades with the shortest possible outage.

f. **The first job for the agents service.** Which work moves there first, given drafting's invariants (generation reserved before provider work, no tools, no automatic retries, no hidden fallback). Also the LLM key policy: one key per project, a platform key, or both.

g. **Onboarding.** Platform admin and tenant onboarding: through screens, or through operator CLI commands as Qivvera manages accounts today.

## Step 1: survey and plan (no code)

Write `docs/blueprint/PLAN.md` with:

- **Gap analysis.** For each BLUEPRINT section (§1–§12): what Qivvera already has, what is missing, and what conflicts. Cite files.
- **Decisions.** (a)–(g) above, plus any others you find, each with your recommendation, the trade-offs and the evidence from the code.
- **Phases.** One pull request per phase. Suggested order: tenancy foundation and migration of existing data → tenant-aware sign-in and sessions → hierarchy, guards, onboarding and invitations → frontend admin screens and context picker → agents service → backend ↔ agents → hosting. For each phase, list its acceptance checks and which existing gates must stay green (`npm run check`, the PostgreSQL suites, the native browser suites).

Then stop and wait for my answers.

## Working rules

- `AGENTS.md` invariants keep applying to every existing feature.
- Tenant identity comes from the server-side session only, never from a request body, query or params. Each new route gets a cross-tenant negative test in the PostgreSQL suites.
- Every id that could repeat across tenants travels with its tenant: cache keys, rooms, jobs, logs.
- Service-to-service auth fails closed. LLM keys and other secrets never appear in logs, checkpoints, responses or browser code.
- Work on the branch I name. Don't push, deploy, or change live resources (Vercel, Neon, GitHub settings, AWS). I do those.
- Keep `PLAN.md` current as phases finish. Say plainly when something has only been tested locally or with fakes, and not run for real.
