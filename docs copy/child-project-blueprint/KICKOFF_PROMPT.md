# Kickoff prompt

Paste everything below the line into a new Claude Code session opened in the new project's repository. Copy this folder into that repository as `docs/blueprint/` first.

---

We are building the platform layer of this project by following an existing product of ours, myDiya-AI. The specification is `docs/blueprint/BLUEPRINT.md`. Read all of it before doing anything else.

**What we're building:** three services. A Next.js frontend, a Node/Express/TypeScript backend API and a Python FastAPI + LangGraph agents service. On top of them: schema-per-tenant Postgres with a Platform → Tenant → Org → Project hierarchy, authentication, role-based authorization, tenant onboarding and invitations, the backend ↔ agents contract with realtime streaming, and AWS deployment on ECS Fargate. Business features of our new domain come later. Do not copy myDiya's domain features (test automation agents, test management, code graph, browser agents).

**Reference code.** `BLUEPRINT.md` §14 lists files in `/home/ascendqe-008/Desktop/myDiya-AI/`. If you can read that path, open those files whenever you need exact behaviour. Treat them as read-only, and never change anything there. Where the blueprint's "Build" differs from the reference, follow Build. §13 lists the reference's known problems: do not reproduce any of them.

## Step 1: survey and plan (no code yet)

1. Read this repository's current code, configuration and docs, and work out what already exists.
2. Write `docs/blueprint/PLAN.md` containing:
   - **Gap analysis:** for each blueprint section (§1–§12), what this repository already has, what is missing, and what conflicts with the blueprint. Cite files.
   - **Open decisions:** list them as questions for me, each with your recommendation and the trade-off. At least these:
     1. Identity: own auth, or Cognito as the authenticator (§4.2)
     2. Tenancy: schema-per-tenant, or shared schema + row-level security (§3.4)
     3. Tenant addressing: a subdomain per tenant with wildcard DNS, or something else (§3.3, §6.1)
     4. Do we need the Org level, and the exact role list for our domain (§3.1)
     5. Role inheritance rules inside `can()` (§5.2)
     6. Data-access layer for tenant data: raw `pg` + SQL files, Kysely, Drizzle or Prisma (§13 #6)
     7. LLM keys: each project brings its own key, a platform key, or both (§7.3)
     8. IaC tool (CDK or Terraform) and the environment/account layout (§11.2)
     9. Anything in this repository that conflicts with the blueprint: keep it, or replace it
   - **Phased plan** using the phases below, adjusted to the gap analysis.
3. Stop and wait for my answers. Don't start Phase 1 until I approve `PLAN.md`.

## Phases (one pull request per phase; each ends with its acceptance checks passing)

| Phase | Scope | Acceptance |
|---|---|---|
| 0. Foundations | Monorepo layout (`frontend/`, `backend/`, `agents/`, `packages/shared/`). Env validation at startup in every service. Logging with correlation ids. `/api/health` and `/health`. docker-compose with Postgres and Redis. CI running lint, typecheck and tests | `docker compose up` plus the three dev servers start; CI is green; a missing required env var stops the service with a clear message |
| 1. Database and tenancy | Platform schema migrations; tenant migrations; a runner that migrates platform + every tenant schema; `createTenantSchema(name)`; seed one platform admin | Creating two tenants gives two schemas at the same migration version; adding a migration upgrades both; the runner is idempotent |
| 2. Authentication | Login for platform and tenant users (by subdomain), httpOnly cookies, 15-minute access token, refresh rotation with reuse detection, logout, single session in Redis and blacklist, rate limits, forgot/reset password, first-login password change, CSRF, the same 401 for every credential failure. Or the Cognito variant, if I chose it | Tests: login, refresh, rotation reuse → session revoked, logout → token rejected, a user of tenant A cannot log in on tenant B's subdomain, CSRF rejected without the token |
| 3. Authorization and hierarchy | Roles seeded; `user_role_assignments`; `getAccess` cached in Redis and invalidated on change; `can()`; `requireTenantRole`, `requireOrgRole` and `requireProjectRole`; CRUD for orgs, projects and members; invitations and emails; deactivation; `GET /me/contexts` for the role picker; audit log | A cross-tenant negative test suite covers **every** route; inheritance tests cover each rule in `can()`; no code reads the schema from the request body, query or params (add a lint rule or a test that greps for it) |
| 4. Frontend shell | Domain resolution (subdomain vs main domain, `*.localhost` in dev); login; route middleware (redirects only); role picker; one portal layout per role; API client with single-flight refresh; socket client | Each role lands in the right portal; an expired access token refreshes once with no duplicate refresh calls; logout clears everything |
| 5. Agents service | FastAPI app; service-token auth that fails closed; `POST /<agent>/turns` → 202 and a background run; LangGraph Postgres checkpointer keyed by `thread_id`; events → backend `/internal/ws/emit`; settled callback; approve/resume; cancel; `GET /<agent>/turns/active`; per-request LLM credentials in a contextvar; usage and cost metrics. Start with **one** simple placeholder agent | With the token unset, every route refuses; a turn streams events to the browser; an interrupt waits for approval and resumes after an agents restart; the LLM key never appears in logs, checkpoints or responses |
| 6. Backend ↔ agents | Encrypted project LLM config (AES-256-GCM); chat sessions and messages; turn table; dispatch; socket rooms named with the schema and access-checked on join; orphaned-turn sweeper at startup; usage stored per tenant, project and user | End-to-end: a project member chats, sees the stream, approves a tool call and sees the final answer; a member of another project cannot join the room |
| 7. AWS | IaC for VPC (private subnets for tasks and RDS), ECR, ECS cluster and services (backend, agents), ALB with HTTPS, Amplify (frontend), RDS Postgres, Redis, Secrets Manager, task roles with no static keys, Route 53 (wildcard if chosen), SES, CloudWatch logs, GitHub OIDC deploy role; deploy workflow: build changed images → run migrations as a one-off task → deploy services one after another with the circuit breaker | A push to the deploy branch deploys dev end to end; a rollback to an earlier image tag works and skips migrations; the agents service is unreachable from the internet |

## Working rules

- Follow `docs/blueprint/BLUEPRINT.md`. If something in it seems wrong for this domain, say so and ask. Don't quietly change it.
- Never take the tenant schema or tenant id from a request body, query or params. They come from the verified token only.
- Every id that can repeat across tenants travels with its schema: cache keys, socket rooms, queue jobs, logs.
- Service-to-service auth fails closed. Secrets never go into logs, checkpoints, API responses or `NEXT_PUBLIC_*`.
- Each guard and each auth path gets a test, including the negative case.
- Keep `docs/blueprint/PLAN.md` up to date as phases finish: what was built, what was deferred, which decisions were made.
- Tell me when something has not been run for real (for example, AWS changes you only planned, or agent behaviour you only tested with fakes).
