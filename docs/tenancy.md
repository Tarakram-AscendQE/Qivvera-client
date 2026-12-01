# Tenants: operator guide

Qivvera keeps each customer (a **tenant**) in its own PostgreSQL schema, `tenant_<name>`. A shared
`platform` schema lists the tenants. Everything runs in one database.

| Schema | Holds |
|---|---|
| `platform` | `platform.tenants` (every tenant, its status and provisioning state) and its migration ledger |
| `tenant_<name>` | That tenant's applications, changes, requirements, assessments, evidence, accounts and PR assurance |
| `public` | Nothing. After adoption it stays empty, and no role may create objects in it. |

Every database call names its tenant. A call without one is refused (`TENANT_CONTEXT_REQUIRED`) before any
SQL runs, so nothing can fall back to the wrong data.

## Settings

| Setting | Meaning |
|---|---|
| `QIVVERA_TENANT` | The tenant this web server serves. Required, except in local review mode. |
| `QIVVERA_WEBHOOK_TENANT` | The tenant GitHub webhook deliveries are stored in. Required when webhooks are enabled. |
| `QIVVERA_MIGRATE_LOCAL=true` | Local review only: creates the tenant if needed (`local` when `QIVVERA_TENANT` is unset) and migrates it. |

The server refuses to start, with one of these codes in the log, when something is wrong:

| Code | What to do |
|---|---|
| `ADOPTION_REQUIRED` | Today's data is still in `public`. Adopt it (see "Moving today's data"). |
| `PLATFORM_MIGRATION_REQUIRED` | Run `npm run migrate`. |
| `TENANT_REQUIRED` | Set `QIVVERA_TENANT`. |
| `TENANT_NOT_FOUND`, `TENANT_SLUG_INVALID` | Check the name with `npm run tenants -- list`. |
| `TENANT_SUSPENDED` | The tenant is suspended. |
| `TENANT_NOT_READY` | Finish it: `npm run tenants -- create <name> --name "<display name>"`. |
| `WEBHOOK_TENANT_REQUIRED` | Set `QIVVERA_WEBHOOK_TENANT`, or turn webhooks off. |

A tenant whose schema is behind or ahead does **not** stop the server. Its requests get
`503 TENANT_SCHEMA_OUT_OF_DATE`, and the log names it once. Run `npm run migrate`; it works again at once,
without a restart. Other tenants are never affected.

## Everyday commands

`DATABASE_URL` (and `DATABASE_SSL_MODE` for a local database) must be set in the environment.

```
npm run tenants -- list                                   # every tenant, status and provisioning state
npm run tenants -- create acme --name "Acme Ltd"          # new tenant: schema, every migration, READY
npm run migrate                                           # platform schema, then every READY tenant
```

- **create** can be run again: it finishes a tenant left `PENDING`, `SCHEMA_READY` or `FAILED`.
- **migrate** carries on past a broken tenant, names it, and exits with an error.
- The **assurance worker** visits every `ACTIVE` + `READY` tenant each round. A tenant whose schema is out
  of date is skipped and named on stderr.
- **Operator scripts** take `--tenant <name>`: `npm run accounts`, `npm run demo:reset`,
  `npm run migrate:pr-assurance`, the permission audit and the recovery rehearsal. It is optional while
  the database has one tenant, and required once there are more (`TENANT_REQUIRED`). See
  [accounts.md](accounts.md) for account commands.

The `tenants` command never reads `.env`: a forgotten `.env` cannot point it at the wrong database. Use
`node --env-file=.env.local backend/scripts/tenants.mjs …` when you mean the local database.

## Moving today's data into tenant `vendorpay`

Today's data lives in Neon, in `public`. It moves once into the new PostgreSQL and becomes tenant
`vendorpay`. **Neon is only ever read**, so it stays a safe copy until you have checked the move.

### What you need

- **PostgreSQL client tools at least as new as Neon's server** (Neon runs PostgreSQL 18). `pg_dump` cannot
  dump a newer server. A PostgreSQL 18 `pg_restore` can restore this data into the PostgreSQL 17 we run:
  this was rehearsed on 2026-12-01 with every row identical (see `docs/blueprint/PLAN.md`, P-11).
- The Neon connection string. Use the **direct** endpoint for `pg_dump` (the host without `-pooler`).
- An empty target database on the new PostgreSQL.

### 1. Rehearse on a throwaway database

```
pg_dump --format=custom --no-password --file=neon.dump "<neon direct connection string>"
pg_restore --no-owner --no-acl --exit-on-error --single-transaction --dbname=<throwaway database> neon.dump
DATABASE_URL=<throwaway database URL> DATABASE_SSL_MODE=disable npm run tenants -- adopt-public vendorpay --name "VendorPay"
```

`--no-owner --no-acl`: Neon's own database roles do not exist in our PostgreSQL, so ownership and grants
are set by us, not copied.

Check the adoption **receipt** (JSON) that `adopt-public` prints:

- `tables` and `totalRows` match the source;
- `runsVerified` and `evidenceVerified` equal the number of assessment runs and evidence records;
- `ledgers` lists the migrations the data had.

Adoption runs in one transaction: it fingerprints every table before and after renaming `public`, and
checks every stored run and evidence digest. If anything differs, nothing changes and it prints a code.

Then bring the tenant up to date and look at it:

```
DATABASE_URL=<throwaway database URL> DATABASE_SSL_MODE=disable npm run migrate
DATABASE_URL=<throwaway database URL> DATABASE_SSL_MODE=disable QIVVERA_TENANT=vendorpay npm start
```

Sign in with an existing account and check that applications, changes and assessments look as before.

### 2. Stop using the old app

Anything written to Neon after the next dump is not copied. Tell users before you start.

### 3. Move for real

Repeat step 1 against the new PostgreSQL instead of the throwaway database: dump Neon again, restore,
`adopt-public vendorpay`, check the receipt, `npm run migrate`.

### 4. Start the new server

Set `QIVVERA_TENANT=vendorpay` (and `QIVVERA_WEBHOOK_TENANT=vendorpay` if webhooks are on), apply the grant
templates (below), then start the server and the worker.

### Undo

While `vendorpay` is the only tenant and nothing has been created in the new `public`:

```
npm run tenants -- release-public vendorpay
```

This renames the schema back to `public` and removes the platform schema, again in one transaction with
the same before-and-after fingerprint. Once a second tenant exists it is refused
(`RELEASE_REQUIRES_ONLY_TENANT`). Neon itself was never changed, so it remains the fallback.

## Database grants

The files in `backend/ops/` are review templates for the database owner; nothing applies them
automatically.

- `platform-permissions.sql`: the web and worker logins may read the tenant list (once per database).
- Every other template: run it **once per tenant schema**. Its header says what to run first for that tenant:
  `SET search_path = tenant_<name>;` and `GRANT USAGE ON SCHEMA tenant_<name> TO <runtime login>;`. Replace
  the role names, as before.
- The original web-runtime grants on the workspace tables (applications, changes, requirements, sessions and
  so on) have **no template yet**; they are reviewed by hand, as before. The permission audit lists anything
  missing or too broad. A test applies every template to a tenant schema and requires the audit to pass.

Then run the permission audit for each tenant:

```
npm run audit:permissions -- --tenant vendorpay
```

## What this does not do

- Choose the tenant from the sign-in address, or manage tenants on screens (next modules).
- Separate GitHub webhook secrets per tenant: one tenant receives deliveries for now.
- Copy or delete a single tenant (`pg_dump --schema`): not needed until a customer leaves.
- Touch Neon, Vercel or AWS. Every command here works only on the database you point it at.
