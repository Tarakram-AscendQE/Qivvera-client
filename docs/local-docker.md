# Local Docker stores (obligation workflow)

For: developers running Qivvera locally. Spec: `spec/obligation-workflow/ARCHITECTURE.md` §8.

`compose.dev.yml` runs the two stores the obligation workflow needs. Every port is bound to `127.0.0.1`.

| Container | Image (pinned) | Port | Holds |
|---|---|---|---|
| `qivvera-pgvector` | `pgvector/pgvector:0.8.0-pg17` (`sha256:40b404964359299eefdd5f8518facf1886c562848cf4de13b6eaf91cb70c2b87`) | 5434 | Database `qivvera`: `platform` and every tenant schema, with pgvector available |
| `qivvera-neo4j-vendorpay` | `neo4j:5.26-community` (`sha256:0bf0ec1c55ca60ea3841fe33615921909b3dd355cd77c1f37ef121fb7192cc88`) | 7474 (browser), 7687 (bolt) | Tenant `vendorpay`'s code and policy graphs (one Neo4j per tenant, P-17) |
| `qivvera-agents` (profile `agents`) | built from `agents/Dockerfile` on `python:3.12-slim-bookworm` (`sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64`) | 8700 | Nothing: the agents service keeps its records in PostgreSQL and Neo4j |

## Secrets

The passwords live in `.env.docker`, which is git-ignored, has file mode 600 and is never committed. It needs:

```
QIVVERA_PG_PASSWORD=<48 hex characters>
QIVVERA_NEO4J_VENDORPAY_PASSWORD=<48 hex characters>
```

Generate each one with `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`. Hex needs no
URL encoding. `.env.local` then uses:

```
DATABASE_URL=postgres://qivvera:<QIVVERA_PG_PASSWORD>@127.0.0.1:5434/qivvera
DATABASE_SSL_MODE=disable
```

Use `127.0.0.1`, not `localhost`. Some sandboxes cannot resolve `localhost`.

## Commands

```bash
docker compose --env-file .env.docker -f compose.dev.yml up -d      # start (data is kept in named volumes)
docker compose --env-file .env.docker -f compose.dev.yml ps         # health
docker compose --env-file .env.docker -f compose.dev.yml stop       # stop, keep data
node --env-file=.env.local backend/scripts/migrate.mjs              # bring platform + tenants up to date (Node 22)
```

## How the local data got here (2026-12-05)

1. The `qivvera` database in `qivvera-local-postgres` (postgres:17-alpine, port 5433) was copied with
   `pg_dump -Fc | pg_restore --no-owner`. That is a logical copy: Alpine and Debian sort text differently, so the data
   folder itself was not reused.
2. Row counts matched for every table (44 tables, 211 rows).
3. `qivvera-local-postgres` is untouched and is the backup. To go back, use the commented-out `DATABASE_URL` in
   `.env.local`; a full copy of the file before the change is in `.env.local.before-pgvector` (git-ignored).
4. The never-started `qivvera-postgres` container was removed. Its volume `qivvera_data` was kept.

## The agents service

The agents service does agent processing only. It has **no database** (P-32): every PostgreSQL read and write goes
through the backend's internal routes, authenticated with a shared service token, and the backend checks the tenant and
every record. Neo4j is the exception: the service still writes and reads the per-tenant graph itself.

### Running the agents service locally

`npm run agents:setup` once (Python 3.12, hashed pins). Then `npm run agents:dev` starts the service from
`agents/.venv` on `127.0.0.1:8700` and restarts it whenever a `.py` file in `agents/qivvera_agents` changes (uvicorn's
reloader, `QIVVERA_AGENTS_RELOAD=true`). It reads only `agents/.env.local` (git-ignored) plus `PATH`, `HOME`, `LANG`,
`LC_ALL`, `TERM` and `TZ` from your shell:

```
QIVVERA_AGENTS_SERVICE_TOKEN=<64 hex characters: openssl rand -hex 32>
QIVVERA_BACKEND_URL=http://127.0.0.1:<the backend's PORT>
```

The backend's `.env.local` needs the same token and the service's address. Without them the backend asks the agents
service for nothing and does not serve the internal routes (the agents service then answers `BACKEND_ROUTES_MISSING`):

```
QIVVERA_AGENTS_URL=http://127.0.0.1:8700
QIVVERA_AGENTS_SERVICE_TOKEN=<the same 64 hex characters>
```

Restart the backend after changing its `.env.local`. Stop the agents service with Ctrl+C. Running
`python -m qivvera_agents` by hand works too, with those variables exported. It refuses to start without the token
(at least 32 characters) or the backend address, and refuses a leftover `QIVVERA_AGENTS_DATABASE_URL`.

Tests: `npm run test:agents` runs pytest against a real backend and a throwaway PostgreSQL (and Neo4j) in Docker.

### The agents' own SQL (`query_db`)

The agents may query the RAG collections with SQL they write (P-23). The backend runs those queries with the
tenant's **read-only login**, scoped to one application (P-29); its password never reaches the agents service.
Without that login, runs still work: the agents simply get no `query_db` tool. To set it up for a tenant:

1. As the owner, create the login (password: 48 hex characters):
   `CREATE ROLE qivvera_rag_reader_vendorpay LOGIN PASSWORD '…';`
2. `SET search_path = tenant_vendorpay; GRANT USAGE ON SCHEMA tenant_vendorpay TO qivvera_rag_reader_vendorpay;`
   then run `backend/server/evaluation/agents-permissions.sql` with the role name filled in. The reader login is one
   per tenant and must never be a member of another role (P-29).
3. Bind it, encrypted for that tenant, with the backend's `DATABASE_URL` and `QIVVERA_CREDENTIAL_KEY` set:
   `QIVVERA_STORE_PASSWORD='…' npm run stores -- bind-vector --role qivvera_rag_reader_vendorpay --tenant vendorpay`.

A deployment runs the backend as the non-owner `qivvera_web`: `backend/server/evaluation/permissions.sql` gives it the
writes the agents need, and row-level security still confines its RAG reads and writes to one application.

### In Docker

`docker compose --env-file .env.docker -f compose.dev.yml --profile agents up -d --build`, with
`QIVVERA_AGENTS_SERVICE_TOKEN` and `QIVVERA_BACKEND_URL` in `.env.docker`. The backend must be reachable from the
container (`host.docker.internal` is mapped to the host; a backend listening on `127.0.0.1` only is not reachable),
so for local work prefer `npm run agents:dev`. `curl -s 127.0.0.1:8700/health` answers `{"status":"ok"}`; every `/v1`
route needs the token. The container runs as a non-root user on a read-only file system with every Linux capability
dropped. External embeddings (OpenAI) stay off until Q7 is answered.

The read-only Jira/Xray MCP server (`qivvera-jira-xray-mcp`, port 8701, P-22) starts with the same profile from the
same image. It has three tools (`jira_get_issue`, `jira_search_issues`, `xray_get_test`), refuses any key outside the
application's projects, and answers 401 without the service token.
