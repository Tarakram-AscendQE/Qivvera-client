# Platform blueprint: a multi-tenant platform with three services

Taken from the myDiya-AI repository (branch `feature/gayathri-mysdet-orchestrator`, commit `a5380b55`, read on 2026-11-30).

Use this as the specification for the platform layer of the new project: the three services, the database, multi-tenancy, authentication, authorization, agent integration and AWS. Do **not** copy myDiya's domain features: test automation agents (myGenie, myAstra, myVega, myNova), test management, code graph or browser agents.

**How to read it**

- **Reference** means what myDiya-AI does today. **Build** means what the new project should do. Where they differ, follow Build. §13 lists every difference and why it exists.
- Reference paths are relative to `/home/ascendqe-008/Desktop/myDiya-AI/`. When the coding agent runs on the same machine, it can open them for exact code. They are read-only reference material.
- Claims marked *(not verified)* could not be confirmed from the repository. Ask the developer before relying on them.

---

## 1. System at a glance

```
                    Browser  (https://<tenant>.<domain>, platform admins on https://<domain>)
                       │  HTTPS + httpOnly cookies               ▲ socket.io (chat stream, progress, notifications)
                       ▼                                         │
 ┌──────────────────────────────┐   REST /api/v1/*   ┌──────────┴──────────────────────────────┐
 │ FRONTEND  Next.js            │ ─────────────────► │ BACKEND API  Node 20 + Express + TS     │
 │ AWS Amplify                  │                    │ ECS Fargate, port 4000, behind an ALB   │
 └──────────────────────────────┘                    │  ├ Postgres: platform schema + 1 schema │
                                                     │  │   per tenant                         │
                                                     │  ├ Redis: sessions, token blacklist,    │
                                                     │  │   rate limits, BullMQ, socket.io     │
                                                     │  ├ S3, SES/SMTP, Cognito, Route 53      │
                                                     │  └ Vault + Presidio (optional, PII)     │
                                                     └──────────┬──────────────────────────────┘
                                internal HTTP + service token   │ ▲ events (/internal/ws/emit)
                                tenant context + decrypted       │ │ turn settled (/internal/.../settled)
                                project LLM config               ▼ │
                                                     ┌────────────────────────────────────────┐
                                                     │ AGENTS  Python 3.12 + FastAPI +        │
                                                     │ LangGraph/deepagents                   │
                                                     │ ECS Fargate, port 7000, no public route│
                                                     │  ├ Postgres: LangGraph checkpointer    │
                                                     │  │   + store                           │
                                                     │  └ LLM providers (per-project key)     │
                                                     └────────────────────────────────────────┘
```

**Boundary rules (Build: all are required)**

1. The browser talks only to the backend. It never calls the agents service.
2. Only the backend authenticates users and decides which tenant a request belongs to. The agents service trusts the backend because of a service token, and gets tenant context in the request payload.
3. Agents send everything the browser should see through the backend: agent → backend internal emit → socket.io room → browser.
4. Secrets that belong to a tenant (LLM keys, integration tokens) are stored encrypted by the backend. The backend decrypts them only to dispatch a run, and the agents service keeps them in request scope only.

---

## 2. Tech stack

| Layer | Reference (myDiya) | Build |
|---|---|---|
| Frontend | Next.js 14 App Router, React 18, TypeScript, Tailwind, Radix/shadcn, TanStack Query, Zustand, React Hook Form + Zod, socket.io-client. Hosted on AWS Amplify (`amplify.yml`) | Same, or the newest stable versions. Keep the Amplify hosting model unless the developer decides otherwise |
| Backend | Node 20, Express 4, TypeScript, `pg` with raw SQL and stored procedures for tenant data, Prisma for older non-tenant models, Zod, helmet, cors, express-rate-limit + rate-limit-redis, jsonwebtoken, bcryptjs, ioredis, BullMQ, socket.io + Redis adapter, pino, OpenTelemetry, swagger-jsdoc, AWS SDK v3 (Cognito, S3, SES, Route 53), node-vault | Same libraries, but **one** data-access layer for tenant data (see §13). The developer chooses which |
| Agents | Python 3.12, FastAPI + uvicorn, LangGraph, LangChain, `deepagents`, `langgraph-checkpoint-postgres`, psycopg pool, `langchain-mcp-adapters`, LangSmith tracing | Same |
| Data | PostgreSQL 16 (RDS on AWS), Redis 7. Vector DB is chosen per project (Qdrant Cloud, Chroma, Pinecone, MongoDB Atlas). Neo4j Aura holds the code graph (domain-specific) | Postgres + Redis. Add a vector DB only if the new domain needs RAG |
| Infrastructure | ECS Fargate, ECR, ALB, Amplify, Route 53, Cognito, S3, SES, CloudWatch Logs, Secrets Manager, KMS, EFS, Cloud Map, GitHub Actions with OIDC | Same services, defined in IaC from day one (see §11) |
| Monorepo | npm workspaces: `frontend`, `backend`, `packages/shared` (shared types and Zod schemas). `mydiya-agents/` has its own Python project | Same layout: `frontend/`, `backend/`, `agents/`, `packages/shared/` |

---

## 3. Multi-tenancy

### 3.1 Hierarchy and roles

```
Platform                        platform_admin            (main domain, platform schema)
 └─ Tenant (customer company)   tenant_admin, co_tenant_admin   (own subdomain, own Postgres schema)
     └─ Org (unit or location)  org_admin, org_member
         └─ Project             project_admin, project_member, project_viewer
```

The roles are seeded into every tenant schema (`tenant_roles`). Reference descriptions:

| role | Meaning |
|---|---|
| `tenant_admin` | Full access to the tenant, including billing |
| `co_tenant_admin` | Full access except billing |
| `org_admin` | Manages one org and its members |
| `org_member` | Belongs to the org's user pool; can be pulled into projects |
| `project_admin` | Manages one project: members, agents, LLM config, documents, API keys |
| `project_member` | Uses the project's agents and data |
| `project_viewer` | Read-only access to agents and conversations |

One user can hold several role assignments at different scopes. After login, the frontend shows a **role picker** (`/role-select`). Each choice opens a portal: `/tenant-admin`, `/suborg-admin`, `/project-admin` or `/project-portal`. Platform admins always go to `/platform-admin`.

### 3.2 Isolation: one Postgres schema per tenant

- **Platform schema** (reference: `platform_mydiya`) holds `platform_users`, `tenants`, `tenant_configs` (subdomain and domain → `schema_name`), `tenant_contacts`, the global agent catalogue, `integration_providers`, `api_keys`, `audit_logs`, error logs, `devices`/`device_codes`. Writes go through stored procedures (`sp_insert_tenant`, `sp_update_tenant`, …) and reads through functions (`fn_get_tenant_by_subdomain`, …).
- **One schema per tenant**, created from a single SQL template that uses a `__SCHEMA__` placeholder. Reference: `backend/src/shared/templates/schema-template.sql`, applied by `backend/src/shared/utils/schemaImport.ts` inside a transaction (`CREATE SCHEMA` → run template → `COMMIT`; on failure `DROP SCHEMA … CASCADE`).
- Identity columns in tenant tables start at 100 **in every schema**. A user id or project id is therefore **not unique across tenants**. Every cache key, socket room, log line and queue job that carries such an id must carry the schema name as well.

**Generic tenant tables to recreate** (open the reference template's first ~460 lines for exact columns):

| Table | Purpose |
|---|---|
| `tenant_users` | Users: email (unique, case-insensitive), password hash, `cognito_user_id`, status ACTIVE/INACTIVE, `email_verified`, `first_login`, soft delete |
| `tenant_roles` | The seeded role list above |
| `orgs` | `org_code`, `org_name` (unique, case-insensitive), status, `show_cost`, soft delete |
| `projects` | `org_id` FK, name, code, type, status, `member_limit`, `project_viewer_limit`, `show_cost_to_members`, soft delete |
| `user_role_assignments` | `tenant_user_id`, `role_id`, `org_id` NULL, `project_id` NULL, status ACTIVE/INACTIVE, `assigned_by`, `deactivated_at`/`deactivated_by` |
| `audit_logs`, `error_logs` | Who did what, and failures |
| `notifications` | In-app notifications |
| `project_llm_configs` | Provider, model, encrypted API key and base URL for each project |
| `integration_configurations` | Encrypted third-party credentials for each project |
| `chat_sessions`, `chat_messages` | Conversations. `thread_id` is also the LangGraph thread |
| `agent_executions`, `agent_progress_events` | Run records and their progress stream |
| `project_agents`, `tenant_agent_assignments` | Which catalogue agents a tenant or project may use |
| usage/cost tables (`rag_usage_events`, `tenant_tokens_cost_visibility`) | Token and cost accounting per tenant, org, project and user |
| `documents`, `document_chunks`, `vector_db_configs` | Only when the domain needs RAG |

**Assignment scope rules:** a tenant-level role has `org_id = project_id = NULL`. An org role sets `org_id`. A project role sets `project_id`. An INACTIVE assignment grants nothing, but the role picker still shows it greyed out.

### 3.3 Resolving the tenant

- Each tenant gets `<subdomain>.<domain>`. Reference: `backend/src/shared/utils/createSubDomains.ts` can create a Route 53 CNAME pointing at `MAIN_DOMAIN_TARGET`, but its only call (`invitations.routes.ts:130`) is commented out and `createTenant.ts` never calls it. How tenant subdomains resolve in production (wildcard record or records made by hand) is *(not verified)*.
- The frontend works out `subdomain` and `isMainDomain` from the hostname (`frontend/src/lib/domain.ts`, which reads `NEXT_PUBLIC_BASE_DOMAIN(S)`) and sends both in the login body.
- The backend maps subdomain → tenant → `schema_name` (`fn_get_tenant_by_subdomain`). From then on, `schema_name` and `tenant_id` live in the signed JWT.
- **Build:** after login, the schema comes **only** from the verified token. Before it is ever placed in SQL, check it against `^[a-z_][a-z0-9_]*$` **and** confirm it is a known tenant (cached lookup in the platform schema).

### 3.4 Schema changes over time (Build: reference gap)

Reference: new tenants get the whole template. Existing tenants are patched by one-off scripts (`backend/scripts/apply-*.ts`). The template keeps growing with repeated `CREATE TABLE IF NOT EXISTS` and `ALTER … ADD COLUMN IF NOT EXISTS` blocks. The platform schema has no migration files in the repository, only database dumps.

Build:

- Numbered migrations for the platform schema (`migrations/platform/NNN_*.sql`) and for tenant schemas (`migrations/tenant/NNN_*.sql`).
- A `schema_migrations` table in **each** schema.
- One runner that brings the platform schema and **every** tenant schema up to date. A new tenant is created by running tenant migrations 001…N on an empty schema, so no separate template exists to drift.
- CI runs the runner as a one-off task **before** rolling out the services.

> **Decision for the developer:** schema-per-tenant gives strong isolation and easy per-tenant export or delete. It costs one migration per tenant and more catalog objects. With hundreds of tenants or more, a shared schema with `tenant_id` plus Postgres row-level security is easier to run. Reference uses schema-per-tenant. Keep it unless the developer decides otherwise.

---

## 4. Authentication

### 4.1 Reference flow

Reference: `backend/src/api/routes/auth.routes.ts` (`validateCredentials`, `createSession`, `/refresh`) and `backend/src/api/middleware/auth.ts`.

1. **Login** `POST /api/v1/auth/login {email, password, subdomain, isMainDomain}`, rate limited per IP (`authRateLimiter`) and per account (`authAccountRateLimiter`).
2. If `isMainDomain`, look the user up in `platform_users` (role `platform_admin`). Otherwise go subdomain → tenant → `<schema>.tenant_users`.
3. Check status, `is_deleted`, `email_verified` and `first_login`, then compare the password with **bcrypt** against the hash stored in the database. A failed attempt is written to the audit log.
4. Load the user's assignments (`getTenantUserRole(schema, userId)` → `[{role, org_id, project_id, membership_status}]`). Access-token claims: `{userId, cognitoUserId, email, role: string[] | 'platform_admin', schema_name, tenant_id}`.
5. **Tokens:** HS256 JWTs signed with `JWT_SECRET`. The access token lasts 7 days. The refresh token lasts 30 days and has `type: 'refresh'`. Both are set as **httpOnly cookies** (`Secure` and `SameSite=None` in production, `Lax` in development). The refresh cookie's `path` is limited to `/api/v1/auth/refresh`. Both are also returned in the response body (for the CLI).
6. **Redis sessions:** one session key per (user, schema) holds the current access token, so each user has **one active session**. A second login returns `409 Already logged in`. `POST /login/force` revokes the old session. Logout and force-login write `blacklist:<token>` to Redis, and every request checks the blacklist.
7. **Refresh** `POST /api/v1/auth/refresh`: verify the refresh JWT, check the blacklist, reload the user, **re-read roles from the database**, issue a new pair and blacklist the old refresh token (rotation). Because of rotation, the frontend API client (`frontend/src/lib/api.ts`) keeps **one refresh in flight** that all concurrent 401s share.
8. **`authenticate` middleware order:** reject `x-device-token` → `x-api-key` (SHA-256 hash looked up in the platform `api_keys`) → Bearer header or `accessToken` cookie → verify → blacklist check → load the user from the tenant or platform schema and require ACTIVE.
9. **Cognito:** at onboarding and invite time, users are created in a Cognito user pool (`AdminCreateUser`, `MessageAction: SUPPRESS`, temporary password) and `cognito_user_id` is stored. Password and status changes are copied to Cognito (`updateCognitoUserStatus.ts`). **Login never checks credentials against Cognito.** The backend's bcrypt check and its own JWT decide everything.
10. **Password flows:** forgot-password emails a reset token (SES/SMTP). Reset updates the database and Cognito. `first_login = true` forces a password change.
11. **CLI:** an OAuth-style device-code flow (`device-flow.ts`). Device-token header authentication is disabled on purpose and fails closed.
12. The websocket handshake uses the same verification: `auth.token`, a Bearer header or the `accessToken` cookie.

### 4.2 Build: choose ONE identity source

- **Option A — own auth** (closest to the reference, fastest): store password hashes (bcrypt or argon2) and issue your own JWTs. Leave out Cognito.
- **Option B — Cognito does authentication:** the frontend signs in with Cognito (Amplify Auth / SRP). The backend verifies Cognito tokens against the pool's JWKS and maps `sub` → tenant user. No passwords in your database. This gives MFA, SSO and federation later.

Do not copy the reference's hybrid, where passwords live in two places and Cognito plays no part in login. The developer picks A or B. Recommend B if SSO or MFA is on the roadmap, A otherwise.

### 4.3 Build: token and session hardening

- Access token: 15 minutes. Refresh token: 7–30 days, rotated, with **reuse detection** (if a revoked refresh token comes back, revoke the whole session family).
- Put identifiers only in the token: `sub`, `schema`, `tenant_id`, `sid`. Resolve roles per request from a Redis-cached access map that is invalidated whenever an assignment changes. Reference keeps roles in a 7-day token, so a removed role keeps working until refresh or logout.
- Return the same `401 Invalid email or password` for an unknown email and for a wrong password. Reference returns `404 USER_NOT_FOUND` and `403 ACCOUNT_DELETED`, which tells anyone which emails exist.
- **CSRF:** cookies with `SameSite=None` need CSRF protection. Reference has `api/middleware/csrf.ts`, but `app.ts` imports it without mounting it, and the frontend's `X-CSRF-Token` header is commented out. Build: double-submit token on every state-changing route, or `SameSite=Lax` with the API on the same site as the frontend.
- `JWT_SECRET` and `ENCRYPTION_KEY` are required at startup in every non-development environment. Startup fails if either is missing.

---

## 5. Authorization

### 5.1 Reference layers

1. **Frontend** `frontend/src/middleware.ts` decodes the `accessToken` cookie **without checking its signature** and only redirects: platform admins go to `/platform-admin`, everyone else to `/role-select`, and anyone without a token to `/login`. This is a convenience, not security.
2. **Backend:** `authenticate` → `requireRole(...)` → resource guards such as `requireActiveProjectAdmin` and `requireActiveProjectMember`. The project-member guard requires an ACTIVE `project_member` or `project_viewer` assignment for `:projectId`, and that the project's org is active and not deleted.
3. **Agents:** a service token only.

### 5.2 Build: one access function, one guard per scope

```ts
// backend/src/auth/access.ts
type Scope = { kind: 'tenant' } | { kind: 'org'; orgId: number } | { kind: 'project'; projectId: number };

// Cached in Redis under access:<schema>:<userId>; cleared on any assignment change.
getAccess(schema, userId): Promise<Assignment[]>

can(access, scope, allowedRoles): boolean   // the ONE place inheritance rules live

// Express guards, all reading schema + userId from req.auth (set by authenticate from the verified token)
requireTenantRole(...roles)
requireOrgRole(orgIdParam, ...roles)
requireProjectRole(projectIdParam, ...roles)
```

- Write the inheritance rules down in `can()`. For example: does a tenant admin pass every org check, and does an org admin pass checks on that org's projects? Ask the developer, then test each rule.
- Guards also check that the parent org and the project are active.
- **Never read the tenant schema from `req.body`, `req.query` or `req.params`.** Reference does this in about 97 places. One example is `requireActiveProjectMember`, which prefers `req.body.context.schema_name` over the token and puts it straight into SQL. A signed-in user could name another tenant's schema, or inject SQL through that field.
- **Cross-tenant tests are part of the build.** For each route, call it as a user of tenant A with ids that belong to tenant B and expect 403 or 404. Reference has these as an ad-hoc script (`backend/scripts/cross-tenant-negative-tests.ts`). Here they belong in the test suite.

---

## 6. Tenant lifecycle

### 6.1 Onboarding a tenant (platform admin)

Reference: `backend/src/controllers/platform-admin/tenants/createTenant.ts`.

1. Check that the tenant name, subdomain or domain and schema name are unused.
2. Insert the tenant (`sp_insert_tenant`) → `tenant_id`.
3. Insert the contacts.
4. Insert `tenant_config` (subdomain/domain id, `schema_name`, plan, …).
5. Create the tenant schema from the template.
6. Assign the default catalogue agents for the tenant's project types (`tenant_agent_assignments`).
7. For each admin: create the Cognito user with a temporary password → insert the tenant user → assign `tenant_admin` → email the invitation with the temporary password.
8. Write the platform audit log. On error, log it and map unique-constraint violations to field errors for the form.

No DNS step runs: the Route 53 helper exists but is not called (§3.3).

**Build:** these steps are not transactional in the reference. A failure at step 7 leaves a tenant with no admin. Store a provisioning status on the tenant (`PENDING → SCHEMA_READY → ADMINS_READY → READY`, or `FAILED` with an error) and run provisioning as an idempotent, retryable job (BullMQ). Use **wildcard DNS** (`*.<domain>` → the frontend and API entry points) so onboarding makes no DNS API call at all.

### 6.2 Users down the hierarchy

- A tenant admin creates orgs and invites org admins.
- An org admin creates projects and assigns project admins.
- A project admin adds members and viewers, up to `member_limit` and `project_viewer_limit`.
- Each role has its own invitation email template (reference: `backend/src/shared/templates/*InvitationEmail.ts`). New users start with `first_login = true`.

### 6.3 Deactivation

Setting `status = INACTIVE` on a user, an assignment or an org removes access at the next request. Guards check status every time. Deletes are soft (`is_deleted`, `deleted_at`).

---

## 7. Agent integration

### 7.1 Contract between backend and agents

The reference flow is the mySDET chat: `backend/src/services/mysdet/session-service.ts` (`startChatTurn`), `backend/src/services/mysdet/agents-gateway.ts` and `mydiya-agents/mainOrchestrator/routes.py`.

```
Browser ──POST /api/v1/<agent>/chat──► Backend
   Backend: authenticate, authorize project, load chat session, decrypt project LLM config,
            create turn row, then:
   Backend ──POST {AGENTS_URL}/<agent>/turns  (header: service token)──► Agents     → 202 Accepted
   Agents run the graph in a background task, streaming as they go:
   Agents  ──POST {BACKEND_URL}/api/v1/internal/ws/emit {room, event, payload}──► Backend ──socket.io──► Browser
   On a human-in-the-loop interrupt: emit chat:tool:approval_required; the user decides in the UI;
   Backend ──POST {AGENTS_URL}/<agent>/approve {thread_id, decision}──► Agents (resume from the checkpoint)
   When finished:
   Agents  ──POST {BACKEND_URL}/api/v1/internal/<agent>/turns/:turnId/settled {status, result, usage}──► Backend
   Backend: persist the messages and usage, mark the turn done, emit chat:stream:end
   Cancel:   Backend ──POST {AGENTS_URL}/<agent>/cancel {thread_id}
   Recovery: on start, the backend calls GET {AGENTS_URL}/<agent>/turns/active and settles turns left
             orphaned (reference: startTurnSweeper)
```

Turn payload shape (Build):

```json
{
  "turn_id": "uuid",
  "thread_id": "uuid  (= chat_sessions.thread_id = LangGraph thread)",
  "schema_name": "tenant_acme",
  "tenant_id": 12,
  "tenant_user_id": 101,
  "project_id": 104,
  "message": "user text",
  "llm_config": { "provider": "openai", "model": "…", "api_key": "<decrypted>", "base_url": null },
  "context": { "…project settings the agent needs…": "…" }
}
```

**Service authentication.** Reference sends `x-internal-ws-token: $INTERNAL_WS_EMIT_TOKEN` in both directions (`backend/src/api/middleware/internal-auth.ts`, `require_service_caller` in `routes.py`). The policy-check agent has its own token (`X-MyHelm-Token: $MYHELM_SERVICE_TOKEN`). The backend's `internalCallerIsTrusted()` **allows every request when the token is unset**. Build: **fail closed** in every environment and compare with a constant-time check (`timingSafeEqual` / `hmac.compare_digest`). If you want a different token for each direction, decide that now.

### 7.2 Inside the agents service

- **FastAPI app.** Reference: `mydiya-agents/agents/api_gateway.py`, with routers for each agent, `GET /health`, and CORS locked to `CORS_ALLOWED_ORIGINS`. Build: the service has no public route at all, so CORS is only defence in depth.
- **Durable state:** a LangGraph **Postgres checkpointer and store**, keyed by `thread_id` (`agents/shared/orchestration/checkpointer.py`). Only the outermost graph gets the checkpointer. Child graphs are compiled with `checkpointer=None` and inherit it through checkpoint namespaces. This is what makes approve/resume and recovery after a restart work.
- **Supervisor pattern:** one orchestrator (deepagents `create_deep_agent`) with its sub-agents registered in one place (`mainOrchestrator/subagents.py`), and middleware for gates, briefs and loop control. Copy the pattern, not the agents.
- **Per-request LLM credentials:** `agents/shared/llm/credentials.py` puts the project's key in a **contextvar** for the run. It never writes to `os.environ`, which is shared by the whole process and would leak one tenant's key into another tenant's run. Never log the key, checkpoint it or return it.
- **Event delivery:** events go out on a single background sender thread (`agents/shared/utils/socket_updates.py`). An ASGI middleware, `DeliverEventsFirst`, holds each HTTP response until the events queued before it have been sent, so the backend never acts on a response ahead of its events.
- **Observability:** LangSmith traces carry `thread_id` metadata. Token usage and cost are counted per call (`agents/shared/observability/execution_metrics.py`) and reported back to the backend for the tenant cost dashboards.

### 7.3 LLM configuration per project

- The project admin saves provider, model, key and base URL. They are stored in `<schema>.project_llm_configs` with the key encrypted using **AES-256-GCM** (`backend/src/shared/utils/encryption.ts`, format `v2:<iv>:<tag>:<ciphertext>`, `ENCRYPTION_KEY` = 64 hex characters).
- When it dispatches a run, the backend decrypts the key (`getActiveLLMConfigForRun`) and sends it in the payload over the private network. When a project has no key, the deployment's own key (`LLM1_*` env vars) is used.
- Build: backend → agents traffic stays inside the VPC (§11). Consider KMS envelope encryption instead of one static `ENCRYPTION_KEY`.

---

## 8. Realtime

- socket.io runs on the backend's HTTP server, with the Redis adapter so several instances can share rooms. The handshake is authenticated like REST (§4.1, step 12).
- Reference rooms: namespace `/project`, room `<projectId>`; chat rooms keyed by thread id; user rooms keyed by tenant (because ids repeat across schemas). Reference: `backend/src/websocket/index.ts`, `backend/src/socket/rooms.ts`.
- Events the frontend listens for: `chat:stream:start|chunk|phase|tool|end|error`, `chat:tool:approval_required`, `chat:tool:approval_status`, `notification`, `agentStatus`, `llmStream`, `receiveMessage`.
- **Build:** every room name includes the schema (`<schema>:project:<id>`, `<schema>:user:<id>`, `<schema>:thread:<id>`). Check the user's access before letting the socket join a room.

---

## 9. Other backend pieces worth keeping

- **Middleware order** (`backend/src/app.ts`): correlation id → helmet (CSP, HSTS, frame-ancestors none) → CORS allow-list function (apex domains and their subdomains, `credentials: true`) → compression → JSON body limit → pino-http → cookie-parser → rate limiter → routes → 404 → error handler.
- **Errors:** an `ApiError` class with `code` and `status`, and one error handler that returns `{error: {code, message}}`.
- **Background work:** BullMQ queues on Redis (ingestion, embeddings, email, webhooks). Sweepers start with the server. Shutdown is graceful, in order: stop sweepers → close socket.io and HTTP → workers → database → Redis → telemetry, with a 30-second hard timeout.
- **Database pool** (`backend/src/config/dbConfig.ts`): TCP keepalive, connection and idle timeouts, a small `min`, `max` set per environment, and a type parser so `timestamp without time zone` is read as UTC. Plan the connection budget: reference shares about 79 RDS slots between every developer and the deployed service.
- **Observability:** pino logs; `x-request-id` correlation id passed on to the agents; OpenTelemetry (Jaeger in local Docker); Sentry; LangSmith.
- **PII (optional):** at document ingestion, Presidio finds PII, the original values go to HashiCorp Vault (KV v2, AppRole) and the text is redacted. See `vault-setup.md`. Leave this out unless the new domain needs it.
- **API docs:** swagger-jsdoc served at `/api/docs`.

---

## 10. Local development

- `docker-compose.yml` runs Postgres 16, Redis 7, Jaeger and, optionally, Chroma, Vault and Presidio.
- Ports: backend 4000, agents 7000, frontend 3000.
- Root scripts: `npm run dev` (backend and frontend together), `npm run db:migrate`. The agents service runs as `python main.py` (uvicorn).
- Subdomain testing locally: `<tenant>.localhost:3000`. The frontend's `domain.ts` understands `*.localhost`.

---

## 11. AWS architecture

### 11.1 Reference deployment (region ap-south-1)

```
GitHub Actions ──OIDC (no stored AWS keys)──► IAM deploy role
   ├─ build Docker images ──► ECR: <app>-backend, <app>-agents   (tags: 12-character commit SHA + latest)
   └─ ecs-deploy action: copy the task definition the service RUNS NOW, swap only the image,
      register a new revision, update the service, wait for COMPLETED (circuit breaker = FAILED)

Route 53: apex + www + tenant subdomains (how tenant names resolve is not verified, see §3.3)
   ├─ Frontend: AWS Amplify (Next.js build of frontend/, deployed per branch)
   └─ API: ALB (HTTPS) ── target group health check GET /api/health ──►
ECS cluster (Fargate)
   ├─ backend service:  backend container :4000  +  presidio-analyzer sidecar :5001
   ├─ agents service:   agents container :7000   (own task role)
   └─ vault service:    1 task, Raft storage on EFS, KMS auto-unseal,
                        Cloud Map name vault.<namespace>.internal, reachable only from the backend's SG
RDS PostgreSQL ── shared by the backend and the agents' checkpointer
S3 (uploads, documents) · SES/SMTP (email) · Cognito (user pool) · Secrets Manager (Vault init keys,
AppRole credentials read as ECS `secrets`) · CloudWatch Logs (/ecs/<task-family>)
External SaaS: Qdrant Cloud, Neo4j Aura, LLM providers, LangSmith
```

Reference files: `.github/workflows/deploy-mydiya-platform-dev.yml`, `.github/actions/ecs-deploy/action.yml`, `.github/workflows/deploy-backend.yml` (migration gate; a rollback deploys an existing image tag and skips migrations), `infrastructure/aws/github-actions-deploy-role.yml` (CloudFormation for the OIDC role), `vault/ecs/provision-aws.sh`, `amplify.yml`, `Dockerfile.backend`, `mydiya-agents/Dockerfile`.

Things learned from running it:

- The deploy compares the running image tag with the pushed commit and rebuilds only services whose files changed.
- Deploy services **one after the other**. A rolling deploy briefly runs old and new tasks together, and two at once went over the account's Fargate vCPU quota.
- Base each new task definition on the revision the service is **running**, not the family's latest. A failed revision rolled back by the circuit breaker is still "latest".
- Images run as a non-root user. Healthchecks: `/api/health` (backend), `/health` (agents).

*(Not verified from the repository, so ask the developer or check the AWS console: how Redis is hosted on AWS, how the backend reaches the agents service (Cloud Map, internal ALB or public URL), how tenant subdomains resolve in DNS, subnet layout, and RDS sizing. `provision-aws.sh` starts tasks with `assignPublicIp=ENABLED`, which suggests public subnets.)*

### 11.2 Build

- **All infrastructure as code** (CDK or Terraform, the developer chooses). Reference only has IaC for the deploy role; everything else was created by hand or with scripts.
- **Separate environments** (dev, staging, prod) with their own RDS, Redis and secrets. Separate AWS accounts are better still.
- **Networking:** the ALB sits in public subnets. ECS tasks and RDS sit in private subnets, with a NAT gateway or VPC endpoints. The agents service is reachable **only** from the backend's security group (Cloud Map or an internal ALB).
- **No static AWS keys.** Reference backend env has `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` for Cognito and Route 53. Build: ECS **task roles** with least-privilege policies.
- **Secrets** come from Secrets Manager (or SSM Parameter Store) into ECS `secrets`, never as plain env values in the task definition.
- **Migrations** run as a one-off ECS task from the new image, before the service update. Rollback deploys skip them.
- Put RDS Proxy (or PgBouncer) in front of RDS if connection slots get tight.
- Frontend: Amplify, or S3 + CloudFront if the frontend becomes a static export.

---

## 12. Environment variables (names only; reference)

| Service | Variables |
|---|---|
| Backend | `NODE_ENV PORT APP_URL FRONTEND_URL BACKEND_URL` · `DB_HOST DB_PORT DB_USER DB_PASSWORD DB_NAME DATABASE_URL DB_POOL_MAX` · `REDIS_URL` · `JWT_SECRET JWT_EXPIRES_IN ENCRYPTION_KEY COOKIE_DOMAIN COOKIE_SHARE_ACROSS_SUBDOMAINS` · `MYDIYA_AGENTS_BASE_URL INTERNAL_WS_EMIT_TOKEN MYHELM_SERVICE_TOKEN` · `AWS_REGION AWS_S3_BUCKET COGNITO_USER_POOL_ID COGNITO_CLIENT_ID HOSTED_ZONE_ID MAIN_DOMAIN_TARGET SENDER_MAIL SMTP_*` · `OPENAI_API_KEY ANTHROPIC_API_KEY OPENROUTER_* DEFAULT_LLM_PROVIDER` · `QDRANT_* VECTOR_DB_PROVIDER` · `VAULT_* PRESIDIO_URL` · `OTEL_ENABLED LANGSMITH_TRACING` |
| Agents | `PORT SOCKET_EVENT_URL BACKEND_INTERNAL_URL INTERNAL_WS_EMIT_TOKEN MYHELM_SERVICE_TOKEN CORS_ALLOWED_ORIGINS` · `DATABASE_URL` or `DB_*` (checkpointer) · `LLM1_PROVIDER LLM1_MODEL LLM1_API_KEY LLM1_BASE_URL LLM1_TEMPERATURE LLM1_MAX_TOKENS` · `LANGSMITH_*` |
| Frontend | `NEXT_PUBLIC_API_URL NEXT_PUBLIC_WS_URL NEXT_PUBLIC_APP_URL NEXT_PUBLIC_BASE_DOMAIN NEXT_PUBLIC_BASE_DOMAINS NEXT_PUBLIC_SENTRY_DSN` |

Build: validate every service's env at startup with a Zod (or pydantic-settings) schema and fail fast. Rename the `MYDIYA_*` and `INTERNAL_WS_EMIT_TOKEN` names to neutral ones (`AGENTS_BASE_URL`, `INTERNAL_SERVICE_TOKEN`).

---

## 13. Reference problems: do not copy

| # | Reference | Why it matters | Build |
|---|---|---|---|
| 1 | Tenant schema read from `req.body` / `req.query` (about 97 places) and put into SQL | A user can read another tenant's data, or inject SQL | Schema comes from the verified token only, then is checked against the pattern and the tenant list |
| 2 | Internal service auth lets every request through when the token is unset | One missing env var exposes internal routes | Fail closed everywhere |
| 3 | `SameSite=None` cookies, CSRF middleware not mounted | CSRF on every state-changing route | Mount CSRF protection, or use SameSite=Lax on the same site |
| 4 | 7-day access token that carries roles | Removed roles keep working for days | 15-minute token; roles from a cached access map |
| 5 | Login returns 404 or 403 for unknown or deleted emails | Anyone can find out which emails exist | The same 401 for every credential failure |
| 6 | Two data layers: Prisma for older models, raw SQL for tenant data | Two ways to do everything; Prisma models know nothing of tenants | One layer for tenant data |
| 7 | No migration system for tenant or platform schemas | Tenants drift; patches are done by hand | Numbered migrations and a runner (§3.4) |
| 8 | Hybrid Cognito: passwords in the database **and** in Cognito; Cognito not used for login | Two sources of truth that drift | One identity source (§4.2) |
| 9 | Static AWS keys in backend env | Long-lived credentials can leak | ECS task roles |
| 10 | Tenant onboarding is not idempotent | Half-made tenants | Provisioning state machine as a job (§6.1) |
| 11 | `NEXT_PUBLIC_ENCRYPTION_KEY` used for "encrypted" browser storage | Anything `NEXT_PUBLIC_*` ships to every browser, so it protects nothing | Keep secrets out of browser storage |
| 12 | `build:prod` is `tsc …; exit 0`, which ignores type errors | Broken code ships | The build fails on type errors |
| 13 | Infrastructure made by hand or with scripts | Hard to rebuild or review | IaC (§11.2) |
| 14 | Vault AppRole token TTL is 8760 hours because the client never renews it | A long-lived token | Renew or log in again on expiry, if you use Vault |
| 15 | User and project ids repeat across tenant schemas, and some keys omit the schema | Collisions across tenants in caches and rooms | Every key carries the schema (§3.2) |

---

## 14. Reference files (read-only, on the developer's machine)

All paths are relative to `/home/ascendqe-008/Desktop/myDiya-AI/`.

| Topic | Files |
|---|---|
| Auth middleware and tokens | `backend/src/api/middleware/auth.ts` |
| Login, session, refresh | `backend/src/api/routes/auth.routes.ts` (`validateCredentials`, `createSession`, `/refresh`) |
| Resource guards | `backend/src/api/middleware/requireActiveProjectMember.ts`, `requireActiveProjectAdmin.ts` |
| Internal service auth | `backend/src/api/middleware/internal-auth.ts` |
| Tenant schema template | `backend/src/shared/templates/schema-template.sql` (generic tables in the first ~460 lines) |
| Schema creation | `backend/src/shared/utils/schemaImport.ts` |
| Tenant onboarding | `backend/src/controllers/platform-admin/tenants/createTenant.ts` |
| Cognito and DNS | `backend/src/shared/utils/createCognitoUser.ts`, `updateCognitoUserStatus.ts`, `createSubDomains.ts` |
| Login lookups | `backend/src/shared/procedures/login/*.ts` |
| Encryption | `backend/src/shared/utils/encryption.ts` |
| DB pool | `backend/src/config/dbConfig.ts` |
| App middleware order | `backend/src/app.ts` |
| Backend → agents | `backend/src/services/mysdet/agents-gateway.ts`, `session-service.ts` (`startChatTurn`) |
| Agents → backend | `backend/src/api/routes/internal-ws.routes.ts`, `internal-mysdet.routes.ts` |
| Websocket | `backend/src/websocket/index.ts`, `backend/src/socket/rooms.ts` |
| Frontend routing and auth | `frontend/src/middleware.ts`, `frontend/src/lib/api.ts`, `frontend/src/lib/domain.ts`, `frontend/src/app/role-select/page.tsx` |
| Agents app | `mydiya-agents/agents/api_gateway.py`, `mydiya-agents/mainOrchestrator/routes.py` |
| Agents internals | `mydiya-agents/agents/shared/llm/credentials.py`, `agents/shared/orchestration/checkpointer.py`, `agents/shared/utils/socket_updates.py`, `mainOrchestrator/subagents.py` |
| Docker | `Dockerfile.backend`, `mydiya-agents/Dockerfile`, `docker-compose.yml` |
| AWS and CI | `.github/workflows/deploy-mydiya-platform-dev.yml`, `.github/actions/ecs-deploy/action.yml`, `.github/workflows/deploy-backend.yml`, `infrastructure/aws/github-actions-deploy-role.yml`, `vault/ecs/provision-aws.sh`, `vault-setup.md`, `amplify.yml` |
