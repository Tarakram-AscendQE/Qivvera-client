# Platform layer: plan and decisions

Status: **Module 1, tenancy-foundation, is implemented** (2026-12-01, verified on commit `53d5f58`; see the
[spec's implementation record](../../spec/platform/SPEC-tenancy-foundation.md#implementation-record-2026-12-01)).
Next: the spec for module 2, `tenant-auth`. The user said to leave Vercel alone, so no hosting has changed:
nothing is deployed or removed. The hosting move (P-09) and the `AGENTS.md` update still wait for the
founder (kickoff conflict a).

- Module map and build order: [spec/platform/capability-map.md](../../spec/platform/capability-map.md).
- Each module's spec records its own detailed decisions and gap analysis.

## Decisions

All decisions below were made by the user on 2026-11-30.

| Id | Topic | Decision | Notes |
|---|---|---|---|
| P-01 | Agents service | Python 3.12 + FastAPI + LangGraph (BLUEPRINT §7) | Qivvera's AI safety rules exist only in JavaScript today (`backend/server/drafting/generator.mjs`). The Python service must rebuild and test them: fixed destinations, no redirects, no automatic retries, no hidden fallback, a reservation before every model call. |
| P-02 | Backend ↔ agents | myDiya's direct HTTP contract with a service token (BLUEPRINT §7.1) | Chosen because streaming is needed. Service authentication fails closed and uses constant-time comparison. |
| P-03 | Live updates | socket.io (BLUEPRINT §8) | Vercel functions cannot hold socket.io connections, which is one reason for P-09. Today's 2-second polling stays as the fallback. |
| P-04 | Redis | Not now; add it when needed | Running socket.io on several backend instances normally uses Redis. The agents-contract spec decides how to run without it. |
| P-05 | Hierarchy and roles | Platform → Tenant → Org → Project. Project roles are `project_admin` plus Qivvera's `AUTHOR`, `POLICY_AUTHORITY` and `VIEWER`, replacing myDiya's `project_member` and `project_viewer`. | The existing code and rules for the three Qivvera roles stay unchanged, including proposer/reviewer separation. Admin roles manage people and settings and never grant the three Qivvera roles. |
| P-06 | Sign-in | Qivvera's own: scrypt hashes, database sessions, HttpOnly `SameSite=Strict` cookie, CSRF, the same answer for an unknown email and a wrong password, sign-out on any role or password change | myDiya is reference only: no JWTs, no Cognito. Tenant scope is added to this mechanism. |
| P-07 | Tenant isolation | One PostgreSQL schema per tenant (BLUEPRINT §3.2) | Known costs: the recovery and permission-audit tools assume the `public` schema in about 20 places (`backend/server/operations/common.mjs`, `permissions.mjs`, `recovery.mjs`) and must take a schema name. Every query already runs through one function (`transaction()` in `backend/server/workflow-store.mjs`), so the schema switch lives in one place. |
| P-08 | Project vs application | A Project holds one or more applications | Today changes belong to an application (`backend/schema.sql`). Existing applications go into a "Default" project inside a "Default" org. |
| P-09 | Hosting | Everything on AWS, like myDiya: ECS for the backend and agents, **AWS Amplify for the frontend** (changed from S3 + CloudFront by the user on 2026-12-01, to match mySDET), RDS for PostgreSQL, infrastructure as code. **Vercel and Neon are dropped completely.** | Today's Neon data is copied once into the new PostgreSQL and becomes tenant `vendorpay` (SPEC-tenancy-foundation, T5). `AGENTS.md` still says to keep Vercel and must be updated. |
| P-10 | Branch | Platform work goes on `feat/platform-tenancy`, created from `feat/pr-assurance-demo` at 53f5ae8 | `main` lacks 78 commits (schema 9, webhooks, PR assurance). Nothing is pushed. |
| P-11 | Local vs Vercel (user, 2026-12-01) | The Vercel deployment and Neon stay exactly as they are: nothing is pushed, deployed or changed there. Local development no longer connects to Neon. Neon's data was copied once, read-only, into a local PostgreSQL 17 (`qivvera-local-postgres` in Docker, `127.0.0.1:5433`, volume `qivvera-local-pgdata`), and `.env.local` points there. | The old `.env.local` is kept as `.env.local.neon-backup` (git-ignored) for the real move later. Neon runs PostgreSQL 18.7 at schema 8, with 7 older tables the code no longer uses. The copy matched Neon row for row (40 tables, 237 rows) and was migrated locally to schema 9. A rehearsal on a throwaway copy adopted it as `vendorpay`, verified the run and evidence, and migrated the tenant to schema 9. The local copy stays in `public` until the server can serve a tenant (Task 10). |
| P-12 | Frontend hosting details (user, 2026-12-01) | The static Vite build (`frontend/public`: `index.html`, `app.js`) is deployed with AWS Amplify, as mySDET deploys its frontend (`amplify.yml`, a deploy per branch). Amplify forwards `/api/*` to the backend, so the page and the API keep one address. | Today's sign-in depends on that one address (host-only `SameSite=Strict` cookie, CSRF, same-origin writes). For the hosting spec: the strict CSP and other security headers move into Amplify's header settings, and with every request arriving through Amplify the backend must read the client IP from trusted forwarded headers for sign-in rate limits (mySDET handles the same in `rate-limiter.ts`). |

## Still open (kickoff a–g)

| Kickoff item | Where it gets decided |
|---|---|
| a. Change of direction | The founder, then the user updates `AGENTS.md` |
| e. Existing data becomes tenant #1 | Decided in SPEC-tenancy-foundation: copied from Neon, then `public` is renamed to `tenant_vendorpay` (T2, T5) |
| f. First job for the agents service; LLM key policy | SPEC-agents-service |
| g. Onboarding through screens or operator commands | SPEC-hierarchy-access |

## Phases

One pull request per phase, in the build order of the capability map. Each module spec lists its acceptance
checks. Every phase keeps the existing gates green: `npm run check`, every PostgreSQL suite and every native
browser suite.
