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

> **Changing (P-32, 2026-12-07):** all database work moves to the Node backend, and the agents service gets no
> database login. Do not create `qivvera_agents` (step 1). The service starts without `QIVVERA_AGENTS_DATABASE_URL`;
> until their work has moved (`spec/obligation-workflow/P-32-database-through-backend.md`), index and evaluation
> requests answer 503 `NOT_MOVED_YET`. Steps 1–3 below describe the design before P-32.

Version 4 of the obligation-workflow add-on installs pgvector in the `extensions` schema (`migrate.mjs` does it; the
local `qivvera` user may create extensions). The agents service then needs two logins of its own and a token:

1. As the owner, create the logins (passwords: 48 hex characters each, kept in `.env.docker`):
   `CREATE ROLE qivvera_agents LOGIN PASSWORD '…'; CREATE ROLE qivvera_rag_reader_vendorpay LOGIN PASSWORD '…';`
2. For each tenant: `SET search_path = tenant_vendorpay; GRANT USAGE ON SCHEMA tenant_vendorpay TO qivvera_agents,
   qivvera_rag_reader_vendorpay;` then run `backend/server/evaluation/agents-permissions.sql` with the two role names
   filled in. The reader login is one per tenant and must never be a member of another role (P-29).
3. Add to `.env.docker`:
   ```
   QIVVERA_AGENTS_SERVICE_TOKEN=<64 hex characters>
   QIVVERA_AGENTS_DATABASE_URL=postgres://qivvera_agents:<password>@postgres:5432/qivvera
   ```
   Inside the compose network the database host is `postgres`, not `127.0.0.1`.
4. Start it: `docker compose --env-file .env.docker -f compose.dev.yml --profile agents up -d --build`.
   `curl -s 127.0.0.1:8700/health` answers `{"status":"ok"}`; every `/v1` route needs the token.

The container runs as a non-root user on a read-only file system with every Linux capability dropped. It refuses to
start without a token of at least 32 characters. External embeddings (OpenAI) stay off until Q7 is answered.

Developing without Docker: `npm run agents:setup` once (Python 3.12, hashed pins), then `npm run test:agents`.

### Running the agents service locally

`npm run agents:dev` starts the service from `agents/.venv` on `127.0.0.1:8700` and restarts it whenever a `.py` file
in `agents/qivvera_agents` changes (uvicorn's reloader, `QIVVERA_AGENTS_RELOAD=true`). It reads only
`agents/.env.local` (git-ignored) plus `PATH`, `HOME`, `LANG`, `LC_ALL`, `TERM` and `TZ` from your shell:

```
QIVVERA_AGENTS_SERVICE_TOKEN=<64 hex characters: openssl rand -hex 32>
QIVVERA_BACKEND_URL=http://127.0.0.1:<the backend's PORT>
```

The backend's `.env.local` needs the same token and the service's address, or it asks the agents service for nothing:

```
QIVVERA_AGENTS_URL=http://127.0.0.1:8700
QIVVERA_AGENTS_SERVICE_TOKEN=<the same 64 hex characters>
```

Stop it with Ctrl+C. Running `python -m qivvera_agents` by hand works too, with those variables exported.

The read-only Jira/Xray MCP server (`qivvera-jira-xray-mcp`, port 8701, P-22) starts with the same profile from the
same image. It has three tools (`jira_get_issue`, `jira_search_issues`, `xray_get_test`), refuses any key outside the
application's projects, and answers 401 without the service token.
