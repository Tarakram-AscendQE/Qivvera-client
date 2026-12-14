# Spec: Change to Frozen Obligation Set — V2 (agentic architecture)

Status: **proposed, 2026-12-04. Awaiting approval.** Replaces V1 of 2026-12-03, whose worker/collector design the
user rejected. Specification only: no code until this is approved and `AGENTS.md` is updated (Q9).

- Tables, collections and graphs: [DATA-MODEL.md](DATA-MODEL.md)
- Modules and build order: [capability-map.md](capability-map.md)
- Screen prototypes: https://claude.ai/artifact/GBZXWDih1yMSQLCLMEoFis (private until shared; the evaluation screen
  still shows the V1 steps and will be updated after approval)

## Objective

An author registers an application, captures a change, picks an open PR and clicks **Evaluate**. A fixed workflow of
agents then reads what it needs from the code graph, the policy graph, the RAG collections and the live Jira, Xray
and GitHub APIs. It turns what it finds into evidence-backed obligations. A Policy Authority reviews them and freezes
the approved set for the PR's exact head commit. Every evaluation's whole flow is saved in the database.

Out of scope now: verification, test execution and disposition. The frozen set is shaped as their input.

## Decisions

| Id | Decision (user) | Date |
|---|---|---|
| P-13 | Author, Policy Authority, Viewer are application-level roles | 2026-12-03 |
| P-14 | Development, policies and automation repos map to today's application, profiles and verifiers repos; one PAT each; `rules-snapshot.json` kept | 2026-12-03 |
| P-15 | Agents extract facts from real data and generate obligations on every evaluation; a Policy Authority reviews every one | 2026-12-03 |
| P-16 | **Agentic RAG, no worker.** A fixed LangGraph workflow (no orchestrator agent). Its AI steps are deep agents that query the stores themselves through tools. | 2026-12-04 |
| P-17 | **Neo4j** holds the code graph and the policy graph, in **one Neo4j Community instance (container) per tenant**. Isolation comes from the instance, because agents write their own Cypher. Enterprise later. | 2026-12-04 |
| P-18 | **pgvector** in each tenant's own schema, **one table per collection** (API endpoints, Jira stories, bugs, incidents, Xray tests); customer-chosen vector DBs later | 2026-12-04 |
| P-19 | **LLM:** bring your own OpenRouter key per application, entered by the author at registration (project admin later). **Embeddings:** an OpenAI key from the environment for now. | 2026-12-03/04 |
| P-20 | Indexes are built at registration and **re-indexed on every Evaluate**; every evaluation's flow is persisted | 2026-12-04 |
| P-21 | **Code graph:** a base graph of the dev repo kept per application; each evaluation indexes its PR on an overlay of that base. TypeScript/JavaScript only. Automation repo graph later. | 2026-12-03 |
| P-22 | **Jira and Xray through MCP**: a Qivvera-owned MCP server (modelled on myDiya's `jira_xray_mcp`) exposing read tools only. The author configures GitHub, Jira and Xray when registering. | 2026-12-04 |
| P-23 | **Agents write their own queries** (SQL and Cypher). They use the deep agents built-in file tools (`ls`, `read_file`, `glob`, `grep`, `write_todos`), plus only what has no built-in: `query_db`, `query_graph` and the Jira/Xray MCP tools. `write_file`, `edit_file`, `execute` and `task` are switched off. | 2026-12-04 |
| P-24 | **2 retries per agent, no token budget for now, at most 50 tool calls per agent.** Tokens used are still recorded. | 2026-12-04 |
| P-35 | **The Change Analyst also does the Code Impact Analyst's job** (`agent.change_analyst`): it says what changed and returns the impact facts, within one 50-call limit. Five lens agents then run in parallel. Asked for by the developer; the architect has not confirmed it yet. | 2026-12-11 |
| P-36 | **Test cases are not an input to obligations.** The Test Coverage Analyst is switched off (commented out in `runner.py` and `prompts.py`); four lens agents run in parallel. Asked for by the developer; the architect has not confirmed it yet. | 2026-12-11 |
| P-37 | **Every deep agent has the file tools, with tighter instructions and guard rails.** The Business, Policy and Risk analysts can read the PR checkout too. For them and the Change Analyst code never says what is required (their REQUIREMENT or CONSTRAINT citing only code is dropped). Outside text is sent only in the user message. A retry is told why the last attempt was rejected (still 2 retries). The Writer is not called with no facts. The Critic sees only candidates code kept and may drop only DUPLICATE or VAGUE ones. Asked for by the developer; the architect has not confirmed it yet. | 2026-12-11 |
| Q1 | Architect: was asked about the vector DB; superseded by P-18 unless the architect objects | — |

Approved by the user on 2026-12-04 (D4 changes P-02 and defers P-03):

| Id | Proposal | Why |
|---|---|---|
| D1 | Indexing is plain code (no AI) inside the agents service. There is no separate worker. | One Python service holds everything AI and index related |
| D2 | *Replaced by P-23.* Agents write their own SQL and Cypher. Safety comes from the databases themselves: a read-only PostgreSQL login per tenant with row-level security per application, and a Neo4j instance per tenant queried in read mode. | Agentic RAG as the user asked, without trusting the model to add a tenant filter |
| D3 | Re-indexing on Evaluate is **incremental**: only what changed since the cursor | A full re-index of all Jira history on every PR would be slow and costly |
| D4 | The backend starts a run with one HTTP call (202 Accepted). The agents service saves every step and event to PostgreSQL, through the backend's internal routes (P-32). The browser polls every 2 s. **This changes P-02** (direct HTTP, chosen for streaming) **and defers P-03** (socket.io). | Persistent by design. Nothing depends on a long-held connection. |
| D5 | Resume works at step level from `evaluation_steps`, with no LangGraph checkpointer tables | One migration system (Qivvera's), and each step's output is already saved |
| D6 | The agents service writes candidates. The backend publishes them as DRAFT obligations. | Obligation and review rules stay in today's code, in one place |
| D7 | Code parsing uses tree-sitter (Python, TS/JS grammars) | Fast, simple, same service. Name-based call matching is good enough for the MVP. |
| D8 | Embeddings use OpenAI `text-embedding-3-small` (1536 dimensions) | Fits pgvector's HNSW index (up to 2,000 dimensions) and is low cost |

## 1. The pieces

```
Browser (React) ──► Backend (Express) ──► PostgreSQL app database, schema tenant_<name>
                         │                   (all tables + pgvector collections)
                         │ HTTP + service token, keys for this run only
                         ▼
                 Agents service (Python: FastAPI + LangGraph + deep agents)
                         ├──► PostgreSQL (rag_* read/write, run records append)
                         ├──► Neo4j, the tenant's own instance (code graph + policy graph)
                         ├──► PR checkout at the head SHA (read-only files, deleted after the run)
                         ├──► GitHub · Jira · Xray APIs (read only)
                         ├──► OpenRouter (application's own key) for agents
                         └──► OpenAI embeddings (platform key from env)
```

| Program | Does | Never does |
|---|---|---|
| Frontend | Screens from the prototypes, polls progress | Holds a secret |
| Backend | Sign-in, roles, registration (checks and encrypts credentials), change capture, PR list, starts runs, publishes candidates, review, freeze | Calls an LLM, builds an index |
| Agents service | Indexing, the evaluation workflow, saving every step | Decrypts a secret at rest, writes obligations or review decisions, keeps a key after the run |

## 2. Indexing

| Collection or graph | Built from | Store | At registration | On every Evaluate |
|---|---|---|---|---|
| Code graph | Development repo, TS/JS (D7) | Neo4j | Base graph at the default branch head | Overlay for files that differ between the base SHA and the PR head SHA |
| Policy graph | Policies repo YAML + `rules-snapshot.json` | Neo4j | At the default branch head | Rebuilt only if the policies commit moved |
| `rag_api_endpoints` | OpenAPI file(s) in the dev repo (path configured), **default branch only** | pgvector | All operations | Re-embedded only if the default branch's spec blob SHA changed. A PR that edits the spec is never indexed: `get_api_endpoint` reads that operation from the file at the head SHA and records it in the ledger, so one PR's unmerged API never leaks into another evaluation. |
| `rag_jira_stories`, `rag_jira_bugs`, `rag_jira_incidents` | Configured Jira projects and issue types (field mapping) | pgvector | Last 24 months (configurable) | Issues updated since the cursor |
| `rag_xray_tests` | Xray tests linked to the configured projects | pgvector | All | Tests updated since the cursor |

Every indexing pass is an `index_runs` row with its cursor before and after. A failed source is recorded: the
evaluation continues, and the gap is shown to the reviewer.

Only default-branch content is ever indexed. Jira and Xray belong to no branch. PR content lives only in the code
graph overlay and in the evaluation's evidence ledger.

**Confirmation before indexing:** embedding sends Jira, Xray and API-doc text to OpenAI. So the first index starts
only after the author has confirmed it at registration, recorded in `ai_processing_consents` (who, when, provider,
model). Nothing is indexed for a tenant until Q7 (may customer data go to external providers?) is answered.

**Code graph details:**
- Base: download the repo at the default branch head with the PAT, then parse every TS/JS file with tree-sitter.
  Nodes are files, functions, classes, methods, routes and tables. Relationships are defines, calls, imports,
  handled by, reads and writes.
- Overlay: parse only the changed files at the PR head into `graph = overlay:<evaluationId>`. Tools read the overlay
  first and the base for everything else.
- Base rebuild: when the default branch has moved far from the base (configurable, e.g. after N merged PRs or
  nightly), so overlays stay small.
- Repository files: the base checkout is deleted after parsing. The PR checkout at the head SHA stays for the whole
  run, because agents read it with the built-in file tools. It is deleted when the run ends. Only the graphs are kept.

## 3. The evaluation workflow

Fixed steps (P-16). The Change Analyst and the lens agents are deep agents; the Writer and the Critic are single
model calls. File tools (`ls`, `read_file`, `glob`, `grep`) read the PR checkout only (P-37). `write_todos` is
allowed (P-23) but the pinned deepagents version does not provide it.

| # | Step (`step_key`) | Agent | Tools | Saves |
|---|---|---|---|---|
| 0 | `start` | Code | — | Status INDEXING, PR checkout at the head SHA |
| 1 | `index.*` (5 in parallel) | Indexer (code, no AI) | — | `index_runs`, cursors |
| 2 | `agent.change_analyst` | **Change Analyst** | `get_pr_diff`, file tools, `query_graph` (code graph) | Changed functions, routes, tables, components (step output, given to every lens agent). Facts: callers, callees, dependencies, data touched (P-35) |
| 3a | `agent.business_analyst` | **Business Analyst** | `query_db` (`rag_jira_stories`), Jira MCP, file tools (context only) | Facts: requirements and acceptance criteria |
| 3b | `agent.policy_analyst` | **Policy Analyst** | `query_graph` (policy graph), file tools (context only) | Facts: which policies apply and what they require |
| 3c | `agent.risk_historian` | **Risk Historian** | `query_db` (`rag_jira_bugs`, `rag_jira_incidents`), Jira MCP, file tools (context only) | Facts: past bugs and incidents, root causes |
| 3d | `agent.api_contract_analyst` | **API Contract Analyst** | `query_db` (`rag_api_endpoints`), file tools (the spec file at the head SHA, if the PR changed it) | Facts: endpoints, schemas, auth, errors |
| 4 | `agent.obligation_writer` | **Obligation Writer** | none: it receives all checked facts from the workflow | `obligation_candidates` |
| 5 | `validate` | Code + **Critic** | Critic: none, it receives the candidates and facts | `validation_flags`; candidates DROPPED with a reason when checks fail |
| 6 | `publish` | Backend (code) | — | DRAFT `obligations` + `obligation_details` + `obligation_facts`; status AWAITING_REVIEW; notifications |

Steps 3a–3d run in parallel. Each lens agent returns its facts as structured output: a statement, a kind, and
citations made of evidence ids plus exact quotes.

**How `publish` starts:**
- When `validate` is DONE, the agents service calls the backend's internal route
  `POST /internal/evaluations/:id/publish` with the service token. It fails closed.
- Publishing is idempotent per evaluation: candidates already published are skipped.
- Backstop: when a status read finds `validate` DONE and nothing published, the backend publishes then.

**How the agent-written queries stay safe (P-23):**
- **`query_db(sql, search_text?)`:**
  - The agents service checks the SQL with PostgreSQL's own parser (`pglast`); the backend then runs it (P-32) on the
    tenant's own read-only PostgreSQL login, which can only see that tenant's `rag_*` tables. Its password never
    leaves the backend.
  - Row-level security limits every row to the run's application. The scope is keyed by the connection's own
    server process id in `rag_scopes`, which only the backend's runtime role writes (P-29). It is not a
    setting: agent SQL can change a setting with `set_config` even in a read-only transaction (tested).
  - One statement only (the extended protocol), and `DISCARD ALL` afterwards, so nothing a query sets reaches the next.
  - Read-only transaction, 10 s statement timeout, at most 200 rows.
  - If `search_text` is given, code embeds it and passes the vector as `$1`, so the agent writes
    `ORDER BY embedding <=> $1`.
- **`query_graph(cypher)`:**
  - Runs on the tenant's own Neo4j instance in a READ transaction. The server rejects writes there
    (`Neo.ClientError.Statement.AccessMode`, proven on a real instance).
  - Before sending, code refuses write and admin clauses, `CALL`, `LOAD CSV`, `USE`, `SHOW`, comments and the
    APOC/dbms/db namespaces.
  - Timeout and at most 200 records.
  - Code drops any record holding a node or relationship of another application. Records of plain values can't be
    checked; this is a known limit within a tenant (P-30).
- **File tools:** a read-only backend rooted at the PR checkout. The agent can't leave that folder and can't write.
- **Jira/Xray MCP:** read tools only. Code adds the credentials.
- **Evidence:** a middleware saves every tool result to `evidence_items` (with its version) and `tool_calls`, and
  labels it with an evidence id, e.g. `[E12]`, before the agent sees it.
- **Citations:** code drops any fact or candidate that cites an id not in this evaluation's ledger, or a quote not
  found exactly in that item.

**Jira and Xray through MCP (P-22):**
- The Jira and Xray tools call a Qivvera-owned MCP server, a separate small container, over the internal network.
- It exposes read tools only: search issues, get issue, get test, get test steps, get test runs. Unlike myDiya's,
  it has no create-issue or comment tools.
- The agent sees only the wrapping tool (for example `get_jira_issue(key)`). Code adds the Jira site, email, token
  and Xray client secret to the MCP call, so the model never sees or chooses them.

**Limits (P-24):**
- At most 50 tool calls per agent.
- **2 automatic retries per agent.** Each attempt is its own `evaluation_steps` row.
- No token budget for now. Tokens used are recorded per step.
- After the retries, the run fails. The author can **Resume** from the last DONE step (D5) or start a new evaluation.

**Statuses:** QUEUED → INDEXING → ANALYSING → AWAITING_REVIEW → IN_REVIEW → FROZEN. Also FAILED, CANCELLED,
INTERRUPTED (heartbeat lost) and SUPERSEDED (a newer head SHA was evaluated for the same change).

## 4. Persistence and traceability

- **Saved for every evaluation:** each step and attempt, each event, each tool call, each evidence item (with the
  text and version the agent saw), each fact and quote, each candidate, each validation flag, then the obligations,
  their review history and the frozen set.
- **Traceability:** obligation → facts → quotes → evidence items → source and version. Because evidence text is
  copied into the ledger, later re-indexing never breaks an old evaluation.
- **Frozen set:** the accepted and rejected obligations with versions and decisions, the head SHA, the index versions
  used (code graph base SHA, policies commit, API spec blob, Jira and Xray cursors) and a SHA-256 digest. It is
  never edited. A new PR commit means a new evaluation.

## 5. Tenants and future scale

- **PostgreSQL:** everything is in the tenant's schema `tenant_<name>` in the one application database (P-07). The tenant
  comes from the session, never from a request.
- **The agents service has no database (P-32):** every PostgreSQL read and write goes through the backend's internal
  routes, which take the tenant from the server side and refuse a request naming another one.
- **Database logins:**
  - The backend writes the agents' run records with its own runtime role (`backend/server/evaluation/permissions.sql`).
    Row-level security binds it too: each RAG read or write scopes its own connection to the application first.
  - Agent-written SQL runs on a separate **read-only login per tenant** (`backend/server/evaluation/agents-permissions.sql`),
    with row-level security by application. The backend holds its password (`npm run stores -- bind-vector`).
  - Tenant provisioning (`npm run tenants -- create`) creates the read-only login. The existing permission audit must pass.
- **pgvector:** the extension lives in an `extensions` schema. Queries add it to `search_path` or schema-qualify
  the `<=>` operator and `vector_cosine_ops`.
- **Neo4j (P-17):**
  - One Community instance (container) per tenant, so an agent's Cypher can only ever see its own tenant.
  - Nodes still carry `applicationId`, and `query_graph` drops other applications' records.
  - Provisioning a tenant starts its Neo4j container and records its address in `store_bindings`.
- **Future:** `store_bindings` names the vector store and graph store per tenant (or per application). A customer's
  own vector DB or a per-tenant Neo4j database is a new binding plus an adapter. Tools and agents don't change.

## 6. Security

- PATs, the Jira token, the Xray secret and the OpenRouter key are encrypted in PostgreSQL (existing AES-256-GCM
  code). Only the backend decrypts them, and only to start a run. The agents service keeps them in memory for that
  run and never in logs, events, checkpoints, `os.environ` or responses (CLAUDE.md).
- All integrations are read-only, with fixed hosts: `api.github.com`, `<site>.atlassian.net`,
  `xray.cloud.getxray.app`, OpenRouter, OpenAI. No redirects.
- Jira, PR and policy text is untrusted, and may try to steer an agent's queries. Each database enforces the limits
  itself: read-only, tenant-only, application-only, timeouts and row caps. So injected instructions can at worst
  waste time. Code checks and authority review catch bad output.
- Before the first index, the author confirms that Jira, Xray and API-doc text goes to the OpenAI embedding model.
  Before each Evaluate, the author confirms that sources go to the shown OpenRouter model and embedding model. Both
  confirmations are recorded.
- The change-capture search can send the typed search text (up to 100 characters) to the embedding model through
  `POST /v1/embed-query`. It is on by default (the founder asked for it; `QIVVERA_INDEX_SEARCH_SEMANTIC=false` turns it
  off), and runs only while the application's EMBEDDING consent stands, the agents service has embeddings on, and the
  application has indexed rows. The consent wording today covers Jira, Xray and API-documentation text for indexing;
  search text is a new kind of data (open question for the architect: widen the wording shown at registration).
- Model severity and confidence are suggestions. The authority sets severity.

## 7. Backend API and screens

Tenant from the session. Every route checks the caller's application role and has a cross-tenant negative test.

| Method and path | Role | Purpose |
|---|---|---|
| `POST /api/registrations/check` (built) | Workspace Author | Check every credential live; save nothing; rate-limited |
| `POST /api/registrations` (built) | Workspace Author | Re-check, then save the application, encrypted integrations, the registrant's AUTHOR role and the optional embedding consent in one transaction |
| `GET /api/applications/:id/integrations` (built) | Any role on the application | Status and non-secret details, never secrets |
| `PATCH /api/applications/:id/integrations` (built) | Author on the application | Replace some integrations; new Jira projects re-check Xray with its stored secret |
| `npm run accounts -- app-roles \| grant-app-role \| revoke-app-role` (built) | Operator | Application roles (P-25); signs the person out |
| `GET /api/applications/:id/index-status` (built) · `POST /api/applications/:id/index` (built) | Any role · Author on the application | Index runs; ask the agents service for a pass (`npm run stores -- bind-graph` binds the tenant's Neo4j) |
| `GET /api/applications/:id/jira/issues?q=[&source=jira]` · `POST …/changes/jira-preview` · `POST …/changes` (built) | Author on the application | Change capture: search (the index first, live Jira as the fallback or with `source=jira`), actor-bound preview (10 min), revalidated atomic confirm, or the form |
| `GET /api/applications/:id/pulls` (built) | Any role on the application | Open PRs with a status for each current head |
| `POST /api/changes/:id/evaluations` (built) | Author on the application | `{pullNumber, expectedHeadSha, aiConfirmed, requestKey}`; the model is the application's OpenRouter default |
| `GET /api/evaluations/:id` · `…/events?after=` (built) · `…/evidence` | Any role on the application | Status with steps, timeline, the saved flow |
| `POST /api/evaluations/:id/cancel` (built) · `…/resume` | Author on the application | Cancel; resume from the last DONE step |
| existing `obligations/*` | as today | Review gains reasons and the application role check |
| `POST /api/evaluations/:id/freeze` · `GET /api/frozen-sets/:id` | Authority · Any | Freeze, read, export |

Agents service (internal, service token, fails closed): `POST /v1/applications/{id}/index` and
`POST /v1/evaluations/{id}/run` (both 202), `POST /v1/evaluations/{id}/cancel`, and `POST /v1/embed-query` (body `{text}` only,
returns `{model, embedding}`; the backend uses it to search the index by meaning, so the backend still calls no model). The backend's internal route back:
`POST /internal/evaluations/:id/publish` (service token, idempotent).

Screens: as in the prototypes. The evaluation page groups steps into **Re-index** and **Agents**, with tool-call
counts and evidence per lens.

## 8. Local development with Docker

Docker Desktop must be running. Everything binds to `127.0.0.1` only.

| Container | Image | Notes |
|---|---|---|
| PostgreSQL 17 + pgvector | `pgvector/pgvector:pg17` | Replaces `postgres:17-alpine` for local dev and the throwaway test databases (`scripts/postgres-container.mjs`). The existing local copy (`qivvera-local-postgres`, P-11) moves over by dump and restore, not by reusing its volume: Alpine (musl) and Debian (glibc) sort text differently, which can break indexes. |
| Neo4j 5 Community, one per tenant | `neo4j:5-community` | Locally one for tenant `vendorpay` (`qivvera-neo4j-vendorpay`), ports 7474 (browser) and 7687 (bolt), its own volume and password. A second tenant gets a second container on other ports. |
| Agents service | Built from the Python service | FastAPI + LangGraph + deep agents |
| Jira/Xray MCP | Built from the MCP server | Read-only tools |

One `docker compose` file starts all four. The Express backend and React frontend keep running with `npm run dev`
as today.

## 9. AWS (P-09)

- ECS Fargate runs `qivvera-web` (Express) and `qivvera-agents` (Python, internal only).
- RDS PostgreSQL 17 with the pgvector extension.
- Neo4j: one ECS task per tenant (Community) with its own persistent volume, internal only (Q4 confirms the
  volume type).
- Amplify serves the frontend.
- Secrets Manager holds the credential key, the service token, the OpenAI embedding key and the Neo4j logins.
- Logs carry tenant, application and evaluation ids, never secrets or source text.

## 10. Build order

1. `app-registration`: repos, PATs, Jira, Xray, OpenRouter key, roles, store bindings
2. `change-capture`: form and Jira import
3. `pr-evaluation`: PR list, Evaluate, run record, progress screen (polling)
4. `indexing`: agents service skeleton, code graph, policy graph, pgvector collections, incremental cursors
5. `agent-workflow`: change analysis, four lenses, synthesis, validation, publish
6. `authority-review` + `frozen-set`: can start alongside 4, using manually added obligations

## AGENTS.md rules this changes (needs the founder, Q9)

| Rule today | Change |
|---|---|
| AI suggestions use "no tools" | Agents use tools and write their own read-only SQL and Cypher (P-16, P-23) |
| No automatic retries | 2 automatic retries per agent (P-24) |
| Generation is reserved (budgeted) before provider work | No token budget for now. A step cap of 50 tool calls per agent instead (P-24). |
| Source-grounded drafts are preparation records; creating a candidate is a separate explicit step | Valid candidates are published as DRAFT obligations automatically (P-15). Every one still needs a Policy Authority. |

Kept: DRAFT status, independent authority review, exact-quote evidence, fixed destinations, explicit
source-processing confirmation, PostgreSQL as the system of record, additive migrations, tenant from the session.

## Testing

- PostgreSQL suites for every route, with cross-tenant and cross-application negatives.
- Tool tests, using adversarial queries written as an injected agent would write them:
  - a query naming another tenant's schema fails;
  - another application's rows are invisible;
  - writes are refused in PostgreSQL and Neo4j;
  - timeouts and row caps hold;
  - citations are checked and ledger rows written.
- Recorded fixtures for GitHub, Jira, Xray and the LLM.
- A small Neo4j test container.
- Native browser suites for the screens.
- AI quality is judged by a person on VendorPay fixture PRs, never claimed by CI.

## Open questions

| # | Question | Blocks |
|---|---|---|
| Q3 | Who may register an application and which roles they get; how today's workspace roles move to applications | Registration |
| Q4 | Neo4j per tenant on AWS: the persistent volume for each ECS task (EBS or EFS) and backups | Deployment |
| Q5 | A single-authority application: who approves that authority's manual obligations? | Review |
| Q6 | Must every candidate be decided before freezing? (this spec: yes) | Review |
| Q7 | Can customer code and Jira text go to OpenRouter and OpenAI? Cost limit per evaluation? | Agent workflow |
| Q8 | Jira Cloud + Xray Cloud only for the MVP? | Registration |
| Q9 | Founder agreement and the `AGENTS.md` update | All code |
