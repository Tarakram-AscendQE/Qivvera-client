# Spec: tenancy-foundation — V1

Status: **implemented on 2026-12-01** (approved 2026-11-30; built after the user's go-ahead on 2026-12-01).
Verified on commit `53d5f58`; see [Implementation record](#implementation-record-2026-12-01).

Module of the [platform capability map](capability-map.md). Nothing depends on it; every other module
builds on it.

## Objective

Qivvera keeps all its data in one PostgreSQL schema (`public`), for one workspace. This module gives every
customer (tenant) its own schema in the same database, plus a small `platform` schema that lists the
tenants. Today's data is copied once from Neon into the new PostgreSQL and becomes **tenant #1,
`vendorpay`**. No row is changed on the way.

After this module:
- the database can hold many tenants, each in its own schema;
- every query runs inside exactly one tenant's schema, and a query with no tenant fails;
- the web server still serves one tenant, named in its configuration. Choosing the tenant from the
  address someone signs in at comes in the next module, `tenant-auth`.

For tenant #1's users, nothing changes.

**Who it is for:** the operator, who creates tenants and runs migrations, and every later module, which
relies on the tenant boundary.

## Decisions (user, 2026-11-30)

| Id | Decision | Why |
|---|---|---|
| P-07 | One PostgreSQL schema per tenant | User decision, recorded in PLAN.md |
| T1 | The platform tables live in a `platform` schema in the same database | One connection string, one pool, one backup. Same as myDiya's `platform_mydiya`. |
| T2 | Today's data becomes tenant #1 by renaming `public` to `tenant_<name>` | Only the schema name changes; no row is copied or rewritten. Afterwards every tenant works the same way. |
| T3 | One assurance worker visits every tenant in turn | Still one process to deploy and watch. |
| T4 | GitHub webhooks serve tenant #1 only for now | Keeps this module small. Per-tenant webhooks are deferred. |
| T5 | Tenant #1 is `vendorpay`. Today's data is copied once from Neon into the new PostgreSQL (`pg_dump` / `pg_restore`), then adopted. | Vercel and Neon are dropped completely. Copying loses nothing and uses the same tools as the recovery rehearsal. |
| T6 | A tenant whose schema is out of date is refused on its own; the other tenants keep working | One customer's problem doesn't take every customer offline. The server stops completely only if the shared platform schema is wrong. |

**Assumptions the user did not correct:**
- **A1.** A tenant schema is named `tenant_<name>`. Before any SQL uses it, the name is checked against
  `^tenant_[a-z][a-z0-9_]{1,40}$` **and** against the tenant list.
- **A2.** The schema is switched per transaction (`set_config('search_path', …, true)`), so a reused
  connection never carries one tenant's setting into the next request. `public` is never on the path, so
  a mistake fails loudly instead of reading the wrong data.
- **A3.** Migration files and checksums stay byte-for-byte the same. They run once per tenant schema.
  A new tenant runs all of them on an empty schema, so no separate template exists that could drift
  (BLUEPRINT §3.4).
- **A4.** The database-wide advisory locks (`pg_advisory_xact_lock`, in about 15 places) stay as they are. They
  are still correct with many tenants, only slower: tenants wait for each other. Per-tenant lock keys are
  deferred.
- **A5.** This module adds no screens. Tenants are created with an operator command, as accounts are today.

## Gap analysis (BLUEPRINT §3.2, §3.4)

| Blueprint | Qivvera today | This module |
|---|---|---|
| §3.2 Platform schema listing tenants | None: one workspace | Adds `platform.tenants` (T1) |
| §3.2 One schema per tenant, made from a template | Every table is in `public` | `public` becomes tenant #1 (T2). New tenants run the migrations; there is no template. |
| §3.2 Ids repeat across tenants | Ids are random TEXT UUIDs, so they don't repeat | The rule still applies: logs and job keys carry the tenant |
| §3.3 Schema name checked against a pattern and the tenant list | Not applicable | A1 |
| §3.4 Numbered migrations, a ledger in each schema, one runner, run before rollout | Numbered migrations and checksum ledgers exist, which is better than myDiya. One schema only. | The runner visits the platform schema, then every tenant schema |
| §9 Background work | Polling worker, one global lock | The worker visits every tenant (T3) |

## Current behaviour

- One pool per repository: six pools, three connections each by default
  (`backend/server/workflow-store.mjs:15`). Every query goes through `transaction()` in
  `workflow-store.mjs`. Nothing calls `pool.query` directly except the health check.
- `npm run migrate` (`backend/scripts/migrate.mjs`) brings one database to schema 9, then brings the
  PR-assurance add-on tables up to date in their own ledger (`pr_assurance_migrations`).
- Startup refuses a database whose schema is missing or newer than 9 (`requireSchema`,
  `MAX_SUPPORTED_SCHEMA_VERSION = 9`).
- The recovery and permission-audit tools assume `public` in about 20 places
  (`backend/server/operations/common.mjs`, `permissions.mjs`, `recovery.mjs`). The grant templates in
  `backend/ops/*.sql` name tables without a schema.
- Webhooks (`POST /api/github/webhook`) use one secret and the repository list in
  `QIVVERA_GITHUB_REPOSITORIES_JSON`.

## New behaviour

### Platform schema

`platform.tenants`:

| Column | Meaning |
|---|---|
| `id` | UUID |
| `slug` | Unique, lower case, e.g. `acme` |
| `schema_name` | `tenant_<slug>` |
| `display_name` | Shown to people |
| `status` | `ACTIVE` or `SUSPENDED` |
| `provisioning` | `PENDING` → `SCHEMA_READY` → `READY`, or `FAILED` with an error |
| `created_at`, `created_by` | When and by whom |

The platform schema has its own migration ledger (`platform.platform_migrations`). Its SQL lives in
`backend/server/tenancy/`, as the PR-assurance add-on keeps its own schema files. Nothing is added under
`backend/migrations/`, because verifier digests include relative paths.

### Tenant context

The web server, the worker and the scripts set the current tenant before any database work. If
`transaction()` finds no tenant, it throws `TENANT_CONTEXT_REQUIRED` before running any SQL.

- **Web server in this phase:** serves exactly the tenant named by `QIVVERA_TENANT`, which must be
  `ACTIVE` and `READY`, or the server refuses to start.
- **Local review mode** (`QIVVERA_MIGRATE_LOCAL=true`): creates and uses a tenant `local` when none exists.
- **Worker:** each round, visits every `ACTIVE` + `READY` tenant and claims work inside that tenant's
  context only.
- **Scripts** (`accounts`, `pr-assurance-reset`, `migrate:pr-assurance`): take `--tenant <slug>`. They
  refuse to run without it when more than one tenant exists.

### Startup check (T6)

- **Platform schema** missing a migration or newer than supported: the server refuses to start.
- **A tenant schema** missing a migration or newer than supported: only that tenant is refused.
  - Its requests get `503 TENANT_SCHEMA_OUT_OF_DATE`.
  - The worker skips it.
  - The log names the tenant, so the operator knows which schema to migrate.
- **Every other tenant** keeps working.

A tenant is checked again on its next use, so it comes back as soon as it has been migrated.

### Creating a tenant

`npm run tenants -- create <slug> --name "<display name>"`:
1. Inserts the tenant as `PENDING`.
2. Creates the schema and records `SCHEMA_READY`.
3. Runs every migration, then records `READY`.

A failure records `FAILED` with the error. Running the command again finishes the job.

### Adopting today's data as tenant #1

`npm run tenants -- adopt-public <slug>` does all of the following in **one transaction**:
- creates the platform schema;
- `ALTER SCHEMA public RENAME TO tenant_<slug>`;
- creates a new, empty `public` with no `CREATE` right for anyone;
- registers the tenant as `ACTIVE` + `READY`.

`release-public <slug>` reverses it, and is allowed only while tenant #1 is the only tenant.

### Operations tools

The permission audit and the recovery rehearsal take a tenant (default: every tenant) and use its schema
wherever they use `public` today. The grant templates gain a `GRANT USAGE ON SCHEMA tenant_<slug>` line.

### Webhooks

Deliveries are stored in the tenant named by `QIVVERA_WEBHOOK_TENANT`. If webhooks are enabled and no
tenant is named, the server refuses to start.

### Moving today's data (T5; the user does this, never Claude)

Neon is only ever read, never changed, so it stays a safe copy until the move has been checked.

1. **Rehearse.**
   - `pg_dump` Neon.
   - `pg_restore` into a disposable local PostgreSQL 17.
   - Run `adopt-public vendorpay` and the checks in success criterion 5.
   - This also confirms that the owner of our own PostgreSQL may rename `public`.
2. **Stop using the old app.** Anything written after the dump is not copied.
3. **Move for real.**
   - `pg_dump` Neon again.
   - `pg_restore` into the new PostgreSQL.
   - Run `adopt-public vendorpay` and the same checks.
4. **Start the new server** with `QIVVERA_TENANT=vendorpay`.

The new PostgreSQL is RDS on AWS (P-09). Until the `hosting` module provides it, the target is a
PostgreSQL 17 we run ourselves.

## Commands

```
npm run check                      # syntax, types, unit + PostgreSQL tests
npm run test:postgres              # every PostgreSQL suite (gains test/tenancy-postgres.test.mjs)
npm run test:browser               # 8 native browser suites (Node 22 + .venv-browser on PATH)
npm run demo:assurance && npm run demo:resolution && npm run demo:generalization
npm run check:engineering          # cumulative engineering gate
npm run migrate                    # platform schema, then every tenant schema
npm run tenants -- list
npm run tenants -- create acme --name "Acme Ltd"
npm run tenants -- adopt-public vendorpay    # restored data in public becomes tenant_vendorpay
npm run tenants -- release-public vendorpay  # undo, only while it is the only tenant
```

## Project structure

```
backend/server/tenancy/context.mjs        tenant context, schema-name check
backend/server/tenancy/registry.mjs       platform.tenants: read (cached), create, status
backend/server/tenancy/platform-schema.sql + migration.mjs   platform schema and its ledger
backend/server/tenancy/provision.mjs      create a tenant: schema + every migration
backend/server/tenancy/adopt.mjs          adopt-public / release-public
backend/scripts/tenants.mjs               operator command
docs/tenancy.md                           operator guide (create, adopt, rehearse, undo)
```

**Changed:**
- `workflow-store.mjs`: switches the schema in `transaction()`.
- `migrate.mjs`: visits every schema.
- The assurance worker: loops over tenants.
- The webhook endpoint: uses the configured tenant.
- `operations/*.mjs`: take a schema.
- The scripts above: take `--tenant`.
- `config.mjs`: reads `QIVVERA_TENANT` and `QIVVERA_WEBHOOK_TENANT`.
- Test helpers and the 8 browser-suite fixtures: create a tenant first.

**Unchanged:** every file in `backend/migrations/`, `backend/verifiers/`, and all route behaviour.

## Code style

The existing ES-module style of `backend/server`. One function owns the rule:

```js
// backend/server/tenancy/context.mjs
import { AsyncLocalStorage } from 'node:async_hooks';

const SCHEMA = /^tenant_[a-z][a-z0-9_]{1,40}$/;
const current = new AsyncLocalStorage();

/** Runs fn with one tenant as the current tenant. The registry has already confirmed the tenant exists. */
export function withTenant(tenant, fn) {
    if (!SCHEMA.test(tenant?.schemaName ?? '')) throw new Error('TENANT_SCHEMA_INVALID');
    return current.run(Object.freeze({ id: tenant.id, slug: tenant.slug, schemaName: tenant.schemaName }), fn);
}

/** The current tenant. Fails closed: there is no default. */
export function currentTenant() {
    const tenant = current.getStore();
    if (!tenant) throw new Error('TENANT_CONTEXT_REQUIRED');
    return tenant;
}

// In transaction(), straight after BEGIN; the value is a bound parameter, never spliced into SQL:
//   await c.query("SELECT set_config('search_path', $1, true)", [currentTenant().schemaName]);
```

Error codes follow the existing `UPPER_SNAKE` style. Logs carry the tenant slug, never secrets.

## Testing strategy

- **New PostgreSQL suite `test/tenancy-postgres.test.mjs`:**
  - two tenants, with a cross-tenant negative test for every repository: workflow, assurance,
    resolution, intake, drafting, templates, accounts and PR assurance;
  - a missing tenant context fails, and bad or unknown schema names are refused;
  - `create` can be repeated, and finishes a failed run;
  - the worker serves both tenants and never mixes them;
  - webhooks reach only the configured tenant.
- **Adoption test:**
  - build a schema-9 database in `public` with the reference demo data;
  - `pg_dump` it and `pg_restore` it into a fresh database, the same path as the real move;
  - run `adopt-public`, then compare every table with the original, using the canonical table dumps
    the operations tools already produce;
  - check that every run's evidence digest still verifies, and that both migration ledgers are unchanged;
  - run `release-public` and compare again.
- **Existing suites:** every PostgreSQL suite and all 8 browser suites run inside a tenant schema, with
  their **assertions unchanged**. Only the setup changes.
- **Tools:** the permission audit and the recovery rehearsal pass against a tenant schema.

## Boundaries

- **Always:**
  - The tenant comes from server-side context only: configuration, the worker's tenant loop or a
    script flag. Never from a request body, query or params.
  - Check every schema name against the pattern **and** the tenant list.
  - Send all database access through `transaction()`.
  - Keep migration, profile and verifier bytes unchanged.
  - Run every gate before saying a slice is done, and commit each verified slice locally.
- **Ask first:**
  - changing advisory-lock keys;
  - adding a dependency;
  - changing any output format of the operations tools;
  - anything that touches Neon, a live database or an AWS resource.
- **Never:**
  - run `adopt-public` against a live or shared database (the user does that);
  - put `public` on the search path;
  - splice an unchecked name into SQL;
  - edit myDiya-AI;
  - push, deploy or change live resources.

## Success criteria

1. `npm run migrate` brings the platform schema and every tenant schema up to date. Running it twice
   changes nothing.
2. `tenants create acme` produces `tenant_acme` at schema 9 with the PR-assurance tables, in state
   `READY`. A forced failure leaves `FAILED` with an error, and running the command again reaches `READY`.
3. Every database call runs inside exactly one tenant schema. A call with no tenant fails with
   `TENANT_CONTEXT_REQUIRED`. Invalid or unknown schema names are refused before any SQL runs.
4. Data written in tenant A cannot be read in tenant B through any repository (tested per repository).
5. After `adopt-public`:
   - every table's rows are identical to before;
   - every evidence digest verifies;
   - both migration ledgers are unchanged.

   `release-public` restores the original layout.
6. With `QIVVERA_TENANT` set, the app behaves exactly as today for that tenant. Every existing PostgreSQL
   and browser suite passes with unchanged assertions.
7. The worker processes queued runs in every `READY` tenant, and never claims a run under another
   tenant's context.
8. Webhooks land only in `QIVVERA_WEBHOOK_TENANT`. Enabled webhooks with no tenant named stop the server
   at startup.
9. The permission audit and the recovery rehearsal pass for a tenant schema.
10. A tenant whose schema is behind or ahead is refused on its own:
    - its requests get `503 TENANT_SCHEMA_OUT_OF_DATE`;
    - the worker skips it, and the log names it;
    - other tenants keep working.

    A platform schema that is behind or ahead stops the server at startup.
11. The following are all green, and the engineering report records the exact commit:
    - `npm run check`;
    - every PostgreSQL suite;
    - the 8 browser suites;
    - the three demos;
    - `npm run check:engineering`.

## Implementation record (2026-12-01)

Branch `feat/platform-tenancy`, tasks 1–16 of [the plan](../../tasks/platform/tenancy-foundation-plan.md), one
commit per task. Nothing was pushed or deployed.

**Final gate**, on the exact commit `53d5f58` in a clean checkout (clean before and after), Node 22.23.5:
`npm run check:engineering` passed every stage (package identity; `npm run check`: 972/972 node tests and
212/212 frontend tests; the three reference demos; all 9 native browser suites; canonical public assets),
and `npm run test:postgres` passed 173/173. PostgreSQL 17 `pg_dump`/`pg_restore` came from the
`postgres:17-alpine` test image (`QIVVERA_PG_BIN_DIR`); they are not installed on this machine.

| # | Criterion | Evidence |
|---|---|---|
| 1 | `migrate`: platform + every tenant, twice changes nothing | `tenancy-postgres`: "migrate brings the platform schema and every tenant up to date, and a second run changes nothing" (Task 6) |
| 2 | `tenants create`: schema 9 + PR assurance, READY; FAILED then READY | `tenancy-postgres`: provisioning tests and the CLI test (Task 5) |
| 3 | One tenant schema per call; none → `TENANT_CONTEXT_REQUIRED`; bad names refused before SQL | `tenancy-context` and `tenancy-postgres` (Tasks 1, 14). Unknown tenants are refused where a tenant is chosen: server startup, worker (registry list), scripts and operations tools (registry lookup) |
| 4 | Tenant A's data unreadable in B, per repository | `tenancy-postgres` "every repository works only in its own tenant" (workflow, accounts, PR assurance: write in A, absent in B; assurance, resolution, intake open only in their tenant; drafting and templates use the workflow and assurance handles), plus the HTTP and worker tests |
| 5 | `adopt-public` keeps rows, evidence, ledgers; `release-public` restores | `tenancy-adoption-postgres` on a real `pg_dump`/`pg_restore` copy; rehearsed on a read-only copy of the real Neon data: 40 tables, 237 rows identical, run and evidence verified (PLAN.md P-11) |
| 6 | `QIVVERA_TENANT`: app as before; suites pass, assertions unchanged | `tenancy-http` starts the real `start.mjs`; every PostgreSQL and browser suite runs inside `tenant_test` (Task 7). One existing call gained a schema argument (`databaseFingerprint(reader, TEST_SCHEMA)`) |
| 7 | Worker serves every READY tenant, never crosses | `tenancy-postgres` worker tests: the same run id in two tenants, each completed with its own evidence in its own schema (Task 11) |
| 8 | Webhooks only in `QIVVERA_WEBHOOK_TENANT`; none named stops startup | `tenancy-http` webhook tests (Task 13) |
| 9 | Permission audit and recovery rehearsal pass for a tenant schema | `operations-postgres` (Tasks 3, 7, 14), including every grant template applied to a tenant schema (Task 15) |
| 10 | Out-of-date tenant refused alone; platform wrong stops server | gate test (Task 8), HTTP 503 and recovery without restart (Task 10), worker skips and names it (Task 11), `PLATFORM_MIGRATION_REQUIRED` at startup (Task 10) |
| 11 | All gates green; exact commit recorded | the final gate above |

**Decisions made while building** (reported to the user as they came up):
- The permission audit and recovery rehearsal scripts take `--tenant`, optional while there is one tenant
  and required (`TENANT_REQUIRED`) when there are several, instead of a combined report over every tenant;
  report formats stay unchanged, and a tenant report adds `schemaName`.
- The fingerprint leaves out the schema name, so a schema renamed by adoption keeps its fingerprint.
- The worker's schema check covers only what the worker uses (assurance, and intake with generalization).
- With `deferSchemaCheck` the PR-assurance service stores nothing at startup; every tenant migration stores
  the bundled rules snapshots instead.
- Operator scripts never fall back to `.env`; the accounts `sql` commands always need `--tenant`.

**Defects found and fixed on the way:** the PR-assurance repository dropped the tenant schema; the adoption
check failed for a narrow runtime login after adoption; the worker grant template missed
`platform.platform_migrations`; two grant templates (resolution, intake) granted UPDATE on whole tables.

**Live systems:** at the user's request (PLAN.md P-11), Neon was read once with a read-only `pg_dump` and
read-only comparisons. Nothing was written to Neon, Vercel was not touched, nothing was pushed or deployed.
Local development uses a local PostgreSQL copy, adopted as tenant `vendorpay`.

**Not done by this module** (still open): hosted deployment, actual runtime grants on a real database,
hosted backup and recovery, independent QE and customer acceptance; the `AGENTS.md` update, which waits for
the founder; a template for the original web-runtime grants on the workspace tables.

## Out of scope (deferred)

| Item | Why |
|---|---|
| Choosing the tenant from the sign-in address; platform admins | Next module, `tenant-auth` |
| Orgs, projects, role assignments, onboarding screens | `hierarchy-access`, `admin-ui` |
| Per-tenant webhooks (own secret and repositories) | T4 |
| Per-tenant advisory-lock keys | A4: still correct without them |
| Per-tenant export and delete tooling (`pg_dump --schema`) | Not needed until a customer leaves |
| Connection pooler, Redis | Not needed yet. Schema-per-tenant shares one set of pools. |
| Removing Vercel and Neon code and settings (`api/index.mjs`, Vercel configuration, `VERCEL_*` variables) | The `hosting` module, which replaces them |

## Open questions

None. Resolved by the user on 2026-11-30:
- tenant #1 is `vendorpay`;
- today's data is copied from Neon (T5);
- an out-of-date tenant is refused on its own (T6).
