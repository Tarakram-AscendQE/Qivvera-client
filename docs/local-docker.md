# Local Docker stores (obligation workflow)

For: developers running Qivvera locally. Spec: `spec/obligation-workflow/ARCHITECTURE.md` §8.

`compose.dev.yml` runs the two stores the obligation workflow needs. Every port is bound to `127.0.0.1`.

| Container | Image (pinned) | Port | Holds |
|---|---|---|---|
| `qivvera-pgvector` | `pgvector/pgvector:0.8.0-pg17` (`sha256:40b404964359299eefdd5f8518facf1886c562848cf4de13b6eaf91cb70c2b87`) | 5434 | Database `qivvera`: `platform` and every tenant schema, with pgvector available |
| `qivvera-neo4j-vendorpay` | `neo4j:5.26-community` (`sha256:0bf0ec1c55ca60ea3841fe33615921909b3dd355cd77c1f37ef121fb7192cc88`) | 7474 (browser), 7687 (bolt) | Tenant `vendorpay`'s code and policy graphs (one Neo4j per tenant, P-17) |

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

## Not yet

`CREATE EXTENSION vector` is a one-time operator step. It is done when the first vector table lands, not before.
The agents service and the Jira/Xray MCP server join `compose.dev.yml` when they are built.
