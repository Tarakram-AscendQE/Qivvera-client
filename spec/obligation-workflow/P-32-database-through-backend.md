# Plan: all database work through the Node backend (P-32)

Status: **built (2026-12-07)**, every slice done; approved by the user the same day. Decision: `docs/blueprint/PLAN.md` P-32.

## Goal

The Python agents service does agent processing only. It has no PostgreSQL login, no database URL and no
`psycopg`. Everything it saves or reads in PostgreSQL goes through internal backend routes, authenticated with the
service token. The backend owns every PostgreSQL connection.

**Neo4j stays in Python (user, 2026-12-07).** The per-tenant graph database is not part of P-32: Python keeps
writing the code and policy graphs and reading them with `query_graph` (P-30), with the password the backend sends
per request. Its connections are few (one driver per index job or run) and do not count against PostgreSQL's limit,
and the code graph is built in Python. It can be revisited later.

| | Today | After |
|---|---|---|
| Python connections | about 16 per run while the six lenses work; about 34 per agents instance; a new connection for every step | **0** |
| Backend connections | its one pool (`pg` default: 10) | the same pool, plus a small read-only pool per tenant for `query_db` (at most 2). Each callback holds a connection for milliseconds, not while a model thinks |
| Reader password (`query_db`) | sent to Python with every run | stays in the backend |

## Rules every slice keeps

- **One endpoint per file** in `backend/api/endpoints/internal/`, listed in `internalRoutes` (`routes.ts`), like
  today's `publish-evaluation.ts`: service token compared in constant time, no session or Origin, mounted inside the
  served tenant, and the route exists only when an agents service is configured.
- **Tenant from the server, never the body.** The body's `tenant` must equal the served tenant or the route refuses
  it. Every route gets a **cross-tenant negative test** (CLAUDE.md), and a test that an evaluation or application of
  another tenant is not found.
- Each route is **one transaction**. Numbering that needs the evaluation's row lock today (events, attempts, evidence
  labels) keeps it, inside that transaction.
- Agents write only to an evaluation that is not final (FROZEN, CANCELLED, SUPERSEDED), as today.
- Python reaches the backend only through one client: the fixed host `QIVVERA_BACKEND_URL`, no redirects, a timeout,
  a size cap (`outbound.py` rules). No secret appears in a log, an error or a response.

## Slices

Each slice is built, tested and committed on its own, and leaves every test suite green.

**0. Start without a database (do first: you can run the service locally after this).** ✅ Done 2026-12-07.
`QIVVERA_AGENTS_DATABASE_URL` becomes optional. Without it the service starts; the index and run routes answer
503 `NOT_MOVED_YET` until their slices are done. Tests: starts with token only; `/health` answers; the two routes
answer 503 without touching a database.

**1. The backend client (Python) and the shared internal-route guard (Node).** ✅ Done 2026-12-07.
`backend_client.py`: one `post`/`get` with the token, tenant in every body, errors mapped to codes. Node: one helper
for "token valid + tenant matches + evaluation (or application) exists in this tenant". Tests: wrong token 401,
other tenant refused, redirect refused, oversized answer refused.

**2. Evaluation progress** (`progress.py`, 11 statements). ✅ Done 2026-12-07. Routes: read progress (status, outputs of DONE steps,
tokens used); set status; add event; start a step attempt (returns its number, at most 3); finish a step (also
updates the heartbeat and token total). `Progress` keeps its methods, so `runner.py` barely changes.

**3. Evidence ledger** (`ledger.py`, 7 statements). ✅ Done 2026-12-07. Routes: add evidence (returns its label E1, E2 …; the same item
twice returns the same label); record a tool call (also the heartbeat); list the evaluation's evidence.

**4. Facts, candidates and validation** (the SQL inside `runner.py`). ✅ Done 2026-12-07. Routes: save a lens's facts in one call (with
citations and dropped-citation flags); list facts; save the writer's candidates in one call (with unknown-fact flags);
list proposed candidates; save validation in one call (flags and drops).

**5. Index records and RAG rows** (`indexing.py`, 10 statements). ✅ Done 2026-12-07. Routes: start an index run (closes a stale one);
finish it; read and save a cursor; read a collection's content digests; save a batch of rows with their vectors;
remove rows no longer in the source. Python still embeds (the OpenAI switch and key stay where they are) and sends the
vectors. The batch route gets its own body cap (a 1536-number vector is about 20 KB of JSON). Found while building it:
the RAG tables have row-level security that binds a non-owner login, so every RAG read and write scopes the backend's
own connection to the application inside its transaction (as the agents indexer did), besides filtering by it.

**6. `query_db` through the backend** (`query_db.py`; P-23, P-29). ✅ Done 2026-12-07 (also: `DISCARD ALL` after each query, so no session setting reaches the next one; the run request carries `queryDb`, never the reader password). Route: run one agent query (`sql`, optional
search vector). Per query the backend takes a connection from the tenant's read-only pool, writes `rag_scopes` for
that connection's own process id and checks it, runs the query in a READ ONLY transaction with a 10 s timeout, keeps
at most 200 rows without the embedding column, then deletes the scope. `test/indexing-postgres.test.mjs` is redone
against the route: another application's rows, another tenant's schema, `set_config`, writes and two statements are all
refused.

**7. Remove the database from Python.** ✅ Done 2026-12-07 (7a code, 7b permissions, 7c docs and compose). Drop the database URL, `tenants.py` and `psycopg` (`requirements.in`,
recompiled with hashes); remove the `qivvera_agents` grants from `agents-permissions.sql` (the reader grants stay,
now used by the backend); update `compose.dev.yml`, `docs/local-docker.md`, the agents README and the text of D4, P-23
and P-29 in `ARCHITECTURE.md`. **Found in slice 5:** a deployment runs the backend as the non-owner `qivvera_web`
(`permissions.sql`), which today may read index runs only. It gets the writes the agents login had (progress, ledger,
facts, candidates, validation, index runs and cursors, the RAG collections, and `rag_scopes` for its own scopes and the
reader's), and `test/evaluation-postgres.test.mjs` checks them. The reader login never gets to write `rag_scopes`.

Gates at the end: `npm run check`, every PostgreSQL suite, `npm run test:agents`, every native browser suite.

## Decided: where the agent's SQL is checked (user, 2026-12-07)

Today's first layer is `pglast`, PostgreSQL's own parser, which exists only in Python. **Python keeps that check**
(it gives the agent a clear reason). The backend enforces the database layers that are the real boundary: the
read-only login, row-level security by process id, a READ ONLY transaction, the timeout, one statement only. Someone
holding the service token can then do no more than Python can today with the reader password, and the password no
longer leaves the backend. No new npm dependency. (Not chosen: also parsing in the backend with `libpg-query`, a new
native dependency.)

## Risks

- `node-postgres` sends a query without parameters over the simple protocol, which accepts several statements in one
  string. The query route must force the extended protocol (`queryMode: 'extended'`), and a test must prove a second
  statement is refused.
- More HTTP calls: every agent tool call becomes two callbacks (evidence, tool-call record). Measured in slice 3;
  batch if it is slow.
- The backend's login owns the tables, so row-level security does not limit it. Every backend statement filters by
  the evaluation or application explicitly, and the tests check it.
