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

### Decisions for the change-to-frozen-obligation workflow (user, 2026-12-03)

Initiative spec: [spec/obligation-workflow/](../../spec/obligation-workflow/capability-map.md), V2 of 2026-12-04
(proposed, awaiting approval). Tables are in `DATA-MODEL.md` there.

| Id | Topic | Decision | Notes |
|---|---|---|---|
| P-13 | Where Qivvera's roles live | `AUTHOR`, `POLICY_AUTHORITY` and `VIEWER` are **application-level** roles. This changes P-05, which made them project roles. | `hierarchy-access` must take this in. How today's workspace roles migrate is open (ARCHITECTURE Q3). |
| P-14 | Repositories per application | Development = today's application repo, automation = verifiers repo, policies = profiles repo, one PAT each. The policies repo keeps `.qivvera/rules-snapshot.json`; its policy documents are also read for retrieval. Jira and Xray credentials are collected at registration. | Today's single shared token becomes three. |
| P-15 | Who creates obligations | On every evaluation, agents extract facts from real data across all sources and generate obligations from them. A Policy Authority reviews every obligation before the set is frozen. | Replaces the 1 Dec diagram's "AI only on the INDETERMINATE path" for obligation creation. |
| P-16 | Agent design (2026-12-04) | **Agentic RAG, no worker.** A fixed LangGraph workflow with no orchestrator agent. Its AI steps are deep agents that query the stores themselves through fixed, read-only tools. | Changes the AGENTS.md "no tools" rule: needs the founder (Q9). |
| P-17 | Graph store (2026-12-04) | **Neo4j** for the code graph and the policy graph, with **one Community instance (container) per tenant**, because agents write their own Cypher. Enterprise later. | Through `store_bindings` (DATA-MODEL.md). |
| P-23 | Agent tools (2026-12-04) | Agents write their own SQL and Cypher. They use the deepagents built-in file tools plus `query_db`, `query_graph` and the Jira/Xray MCP tools. Write, edit, execute and task are off. Isolation comes from the databases: a per-tenant read-only PostgreSQL login with row-level security, and the per-tenant Neo4j instance. | AGENTS.md change (Q9). |
| P-24 | Retries and limits (2026-12-04) | 2 automatic retries per agent, no token budget for now, at most 50 tool calls per agent. | AGENTS.md change (Q9). |
| P-18 | Vector store (2026-12-04) | **pgvector** in each tenant's own schema, one table per collection (API endpoints, Jira stories, bugs, incidents, Xray tests). Customer-chosen vector DBs later. | Replaces the open vector-store question. |
| P-19 | Models (2026-12-03/04) | Agents: bring your own **OpenRouter** key per application, entered by the author at registration (project admin later). Embeddings: an **OpenAI** key from the environment for now. | |
| P-20 | Indexing and persistence (2026-12-04) | Indexes are built at registration and re-indexed on every Evaluate. Every evaluation's flow is saved in the database. | |
| P-22 | Jira and Xray access (2026-12-04) | Agents reach Jira and Xray through an **MCP server** (modelled on myDiya's `jira_xray_mcp`). Only read tools are exposed, and credentials are injected by code, never seen by the model. The user approved D1–D8 of the V2 spec the same day. | |
| P-25 | Who grants application roles (2026-12-05) | Whoever registers an application becomes its **Author** automatically. **Policy Authority** and **Viewer** are granted with the operator command line, as accounts are today. Nobody can grant a role to themselves. Existing screens keep today's workspace roles for now. | Answers ARCHITECTURE Q3 |
| P-26 | Agents code (2026-12-05) | The Python agents service lives in an `agents/` folder in this repository. | |
| P-27 | Start of coding (2026-12-05) | The user authorized coding on branch `feat/obligation-workflow` **before the founder's sign-off on the AGENTS.md changes (Q9)**. The non-AI slices come first. Indexing and agents on real data wait for Q7 (may customer data go to external AI?). | `AGENTS.md` itself is left for the user to update. |
| P-28 | Founder sign-off (user, 2026-12-06) | The founder agreed to the AGENTS.md changes this design needs: AI agents use tools, 2 automatic retries per agent, and no token budget (with the 50-tool-call cap). This answers Q9. The user asked to complete every remaining phase without stopping for phase approval. | The text of AGENTS.md is still to be updated by the user. Q7 (customer data to external AI) stays open: agents are built and tested on fakes. |
| P-29 | Application scope for agent-written SQL (security fix, 2026-12-06) | Agent SQL is limited to one application by the **database connection's own process id** (`rag_scopes`, written only by the agents service's login), not by a setting. A test showed that a read-only query can call `set_config` and read another application's rows when the filter is a setting (D2 as first written). Tenants stay apart by a read-only login per tenant with grants in its own schema only. | `backend/server/evaluation/schema-v4.sql`, `agents-permissions.sql`, `test/indexing-postgres.test.mjs`. Not a product choice: reported to the user. |
| P-30 | Graph reads by agents (2026-12-06) | `query_graph` runs in a READ transaction (the server refuses writes: `Neo.ClientError.Statement.AccessMode`, tested on a real instance), after code refuses write/admin clauses, `CALL`, `LOAD CSV`, `USE`, `SHOW`, comments and the APOC/dbms/db namespaces. **Known limit:** dropping records of another application only works for records holding nodes or relationships. A record of plain values (`RETURN n.name`) can't be checked, so within one tenant an agent could read another application's graph values. Tenants are separated by their own Neo4j instance (P-17). | Open for the architect: a Neo4j instance (or Enterprise database) per application would close the gap within a tenant. Neo4j containers should also have no outbound network in deployment, so `LOAD CSV` could never reach a URL even if a check missed it. |
| P-31 | Publishing generated obligations (2026-12-06) | Each valid candidate becomes a DRAFT through today's obligation code. Its **proposer is the person who asked for the evaluation**, so today's independent-review rule keeps them from approving the agents' output. **Criticality is MEDIUM** until an authority sets it: model output never sets criticality, status, authority or mappings. The source is `qivvera-evaluation:<id>` at the head SHA. | `backend/server/evaluation/publish.mjs`, `workflow-repository.mjs` `addGeneratedObligations`. A step that used all 3 attempts cannot be retried by a resume; evaluate again. |
| P-21 | Code graph (2026-12-03) | A base graph of the dev repo per application, plus an overlay for each evaluation's PR. TypeScript/JavaScript only. Automation repo graph later. | |
| P-32 | Database access (user, 2026-12-07) | **All PostgreSQL work goes through the Node backend.** The Python agents service does agent processing only and has no database login. Its writes (evaluation progress and events, tool calls, evidence, facts, candidates, index runs, RAG rows) and the agents' own SQL (`query_db`) become calls to internal backend routes, authenticated with the service token. The user's reason: fewer database connections. **This changes D4** (the agents service saved every step to PostgreSQL), **how P-23's `query_db` runs** (agents still write the SQL; the backend checks it and runs it with the tenant's read-only login) and **where P-29's scope is written** (by the backend, for the reader connection it holds). | Plan approved by the user (2026-12-07): `spec/obligation-workflow/P-32-database-through-backend.md`. The agent's SQL is still checked in Python (`pglast`); the backend enforces the database layers. Slice 0 (2026-12-07): the service starts without a database URL; index and run requests answer 503 `NOT_MOVED_YET` until their work has moved. The `qivvera_agents` login is deliberately not created. Counted from the code before the change: the six lenses run at once, and each holds its step's connection and its agent's connection (plus a read-only one for the 4 lenses with `query_db`) while the model works. That is about 16 connections for one run, and about 34 per agents instance with 2 runs and 2 index jobs. There is no pool, so every step opens new connections. |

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
