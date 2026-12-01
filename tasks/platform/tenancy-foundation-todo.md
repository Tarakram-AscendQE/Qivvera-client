# Tasks: tenancy-foundation

Plan: [tenancy-foundation-plan.md](tenancy-foundation-plan.md) · Spec:
[SPEC-tenancy-foundation.md](../../spec/platform/SPEC-tenancy-foundation.md)

**Commands used below:**

| Short name | Command |
|---|---|
| `focused` | `node scripts/with-postgres.mjs node --test --test-concurrency=1 <test files>` |
| `check` | `npm run check` |
| `pg` | `npm run test:postgres` |
| `browser` | `npm run test:browser`, with Node 22 and `.venv-browser` on `PATH` |
| `engineering` | `npm run check:engineering` |

Every task: commit locally once its verification passes. Never push.

---

## Phase 1: Foundation and the riskiest step

### Task 1: Tenant context and the schema switch

**Description:** Add `tenancy/context.mjs`, with `withTenant`, `currentTenant` and the schema-name check.
`transaction()` in `workflow-store.mjs` then sets `search_path`, for that transaction only, to the
handle's fixed schema (`openDatabase({ schema })`) or to the current tenant. With neither, behaviour
stays exactly as today. That temporary fallback is removed in Task 14.

**Acceptance criteria:**
- [x] With a tenant set, a query sees only that schema, and `public` is not on the path. Data written in
      schema A can't be read in schema B.
- [x] A bad schema name is refused before any SQL (`TENANT_SCHEMA_INVALID`). A fixed schema and a context
      that differ fail with `TENANT_CONTEXT_CONFLICT`.
- [x] With no tenant, every existing suite behaves as before.

**Verification:** `focused` on `test/tenancy-context.test.mjs` and `test/tenancy-postgres.test.mjs`; then
`check`.

**Dependencies:** None

**Files:**
- `backend/server/tenancy/context.mjs`
- `backend/server/workflow-store.mjs`
- `test/tenancy-context.test.mjs`
- `test/tenancy-postgres.test.mjs`
- `package.json` (adds the new suite to `test:postgres`)

**Scope:** M

### Task 2: Platform schema and tenant registry

**Description:** The `platform` schema, with `platform.tenants` and its own migration ledger
`platform.platform_migrations`, kept in `backend/server/tenancy/` like the PR-assurance add-on.
`registry.mjs` handles:
- creating a tenant as `PENDING`;
- changing its provisioning state;
- finding a tenant by slug (cached, cleared on change);
- listing the tenants that are `ACTIVE` and `READY`.

**Acceptance criteria:**
- [x] The platform migration creates both tables. Running it twice changes nothing. A changed checksum
      fails.
- [x] Bad slugs, duplicate slugs and the reserved names `public` and `platform` are refused. A lookup
      returns `tenant_<slug>`.

**Verification:** `focused` on `test/tenancy-postgres.test.mjs`; then `check`.

**Dependencies:** Task 1

**Files:**
- `backend/server/tenancy/platform-schema.sql`
- `backend/server/tenancy/migration.mjs`
- `backend/server/tenancy/registry.mjs`
- `test/tenancy-postgres.test.mjs`

**Scope:** M

### Task 3: Operations tools take a schema

**Description:** `databaseFingerprint`, `requireCurrentSchema`, the permission audit and the recovery
rehearsal use a given schema wherever they now use `public`. Until Task 14 the default stays `public`.
The two operator scripts take `--tenant`.

**Acceptance criteria:**
- [x] Each tool works against a `tenant_*` schema. Report formats are unchanged; if one has to change,
      ask the user first.
- [x] The existing operations suites pass unchanged against `public`. A new case passes against a tenant
      schema.

**Verification:** `focused` on `test/operations.test.mjs` and `test/operations-postgres.test.mjs`; then
`check`.

**Dependencies:** Task 1

**Files:**
- `backend/server/operations/common.mjs`
- `backend/server/operations/permissions.mjs`
- `backend/server/operations/recovery.mjs`
- `backend/scripts/audit-permissions.mjs`
- `backend/scripts/rehearse-recovery.mjs`

**Scope:** M

### Task 4: `adopt-public` / `release-public` (highest risk, so early)

**Description:** `tenancy/adopt.mjs` does all of the following in **one transaction**:
- runs the platform migration;
- `ALTER SCHEMA public RENAME TO tenant_<slug>`;
- creates a new, empty `public` that nobody can create tables in;
- registers the tenant as `ACTIVE` + `READY`.

`release-public` reverses it, and is allowed only while there is one tenant. Both are exposed through
`npm run tenants -- adopt-public | release-public | list`.

**Acceptance criteria:**
- [x] Take a schema-9 database built from the reference demo data, pass it through
      `pg_dump` / `pg_restore --no-owner --no-acl`, then adopt it. Afterwards:
      - every table is identical (equal `databaseFingerprint`);
      - every stored run passes `validateStoredRun`;
      - both migration ledgers are unchanged.
- [x] A failure part-way leaves the database exactly as it was.
- [x] `release-public` restores the original fingerprint, and refuses when a second tenant exists.

**Verification:** `focused` on `test/tenancy-adoption-postgres.test.mjs`; then `check`. Needs `pg_dump`
and `pg_restore`, which the recovery rehearsal already uses.

**Dependencies:** Tasks 2, 3

**Files:**
- `backend/server/tenancy/adopt.mjs`
- `backend/scripts/tenants.mjs`
- `package.json` (`tenants` script)
- `test/tenancy-adoption-postgres.test.mjs`

**Scope:** M

### Checkpoint A: adoption proven
- [x] Tasks 1–4 committed; `check` and `pg` green.
- [x] Show the user the before/after evidence. If renaming `public` failed, stop here and ask.

---

## Phase 2: Tenants everywhere in the data layer

### Task 5: Shared tenant migrations, provisioning, `tenants create` / `list`

**Description:**
- Move the migration list out of `migrate.mjs` into `tenancy/tenant-schema.mjs`, which offers:
  - `migrateTenantSchema`: runs every tenant migration;
  - `requireTenantSchema`: runs every schema check and fails with `TENANT_SCHEMA_OUT_OF_DATE`.
- `tenancy/provision.mjs` creates a tenant: `PENDING` → `CREATE SCHEMA` → `SCHEMA_READY` → migrations →
  `READY`. A failure records `FAILED` with the error. Running it again finishes the job.

**Acceptance criteria:**
- [x] `tenants create acme` gives `tenant_acme` at schema 9, with the PR-assurance tables, in state
      `READY`.
- [x] A forced failure leaves `FAILED` with an error, and running again reaches `READY`.
- [x] `requireTenantSchema` refuses a schema that is one migration behind, or ahead.

**Verification:** `focused` on `test/tenancy-postgres.test.mjs`; then `check`.

**Dependencies:** Task 2

**Files:**
- `backend/server/tenancy/tenant-schema.mjs`
- `backend/server/tenancy/provision.mjs`
- `backend/scripts/tenants.mjs`
- `backend/scripts/migrate.mjs` (uses the shared list)
- `test/tenancy-postgres.test.mjs`

**Scope:** M

### Task 6: `npm run migrate` visits the platform schema and every tenant

**Description:** `migrate` brings the platform schema up to date, then every tenant. It carries on past a
broken tenant, lists the failures and exits with an error. If it finds Qivvera tables in `public` with no
platform schema, it refuses with `ADOPTION_REQUIRED` instead of migrating `public`.

**Acceptance criteria:**
- [x] Running it twice changes nothing.
- [x] A broken tenant is named, the others are still migrated, and the exit code is non-zero.
- [x] An unadopted database is refused with `ADOPTION_REQUIRED`.

**Verification:** `focused` on `test/tenancy-postgres.test.mjs`; then `check`.

**Dependencies:** Task 5

**Files:**
- `backend/scripts/migrate.mjs`
- `test/tenancy-postgres.test.mjs`

**Scope:** S

### Task 7: Every test suite runs inside a tenant schema

**Description:** `testDatabase()` and `createDisposableDatabase()` create the platform schema and
`tenant_test`, then hand out options fixed to that schema. Helpers that build their own options do the
same.

**Acceptance criteria:**
- [x] Every PostgreSQL suite and all 8 browser suites pass with **unchanged assertions**.
- [x] A guard test shows `public` holds no Qivvera table during the suites.

**Verification:** `check`, `pg`, `browser`.

**Dependencies:** Task 5

**Files:**
- `test/postgres-fixture-database.mjs`
- `test/postgres-test-database.mjs`
- `test/assurance-helpers.mjs`
- `test/generalization-helpers.mjs`
- any other helper that builds its own database options

**Scope:** M

### Checkpoint B: existing behaviour inside a tenant
- [x] Tasks 5–7 committed; `check`, `pg` and `browser` green. Review with the user.

---

## Phase 3: Server, worker, scripts, webhooks

### Task 8: Per-tenant gate; workflow and accounts repositories can defer their check

**Description:** `tenancy/gate.mjs` runs `requireTenantSchema` for a tenant once and remembers the result.
It checks a refused tenant again on its next use. `openWorkflowRepository` and `openAccountRepository`
accept `deferSchemaCheck`, which skips their own check at open.

**Acceptance criteria:**
- [x] With `deferSchemaCheck`, opening against an out-of-date schema succeeds. The gate refuses that
      tenant, then accepts it once it has been migrated.
- [x] Without the option, behaviour is unchanged.

**Verification:** `focused` on `test/tenancy-postgres.test.mjs`; then `check`.

**Dependencies:** Task 7

**Files:**
- `backend/server/tenancy/gate.mjs`
- `backend/server/workflow-repository.mjs`
- `backend/server/accounts/repository.mjs`
- `test/tenancy-postgres.test.mjs`

**Scope:** M

### Task 9: The other repositories can defer their check

**Description:** The same `deferSchemaCheck` option, one line each, for the assurance, resolution and
intake repositories and the PR-assurance service.

**Acceptance criteria:**
- [x] Each one opens against an out-of-date schema when deferred, and is unchanged otherwise.

**Verification:** `focused` on `test/tenancy-postgres.test.mjs`; then `check`.

**Dependencies:** Task 8

**Files:**
- `backend/server/assurance/repository.mjs`
- `backend/server/resolution/repository.mjs`
- `backend/server/intake/repository.mjs`
- `backend/server/pr-assurance/service.mjs`

**Scope:** S

### Task 10: Web server serves `QIVVERA_TENANT`

**Description:**
- `config.mjs` reads `QIVVERA_TENANT`.
- `start.mjs` and `api/index.mjs` open repositories with `deferSchemaCheck`. At startup the tenant must be
  `ACTIVE` + `READY` and must have at least one active account, as today.
- `app.ts` runs each request inside `withTenant` and the gate. An out-of-date tenant gets
  `503 TENANT_SCHEMA_OUT_OF_DATE`.
- Local review mode creates and uses tenant `local` when none exists.

**Acceptance criteria:**
- [x] With `QIVVERA_TENANT` set, the app behaves as today. A missing, unknown or suspended tenant stops
      startup.
- [x] An out-of-date tenant gets 503 on every request, and works again after `migrate` without a restart.

**Verification:** `focused` on `test/tenancy-http.test.mjs`; then `check`, `pg`, `browser`.

**Dependencies:** Tasks 8, 9

**Files:**
- `backend/server/config.mjs`
- `backend/server/start.mjs`
- `api/index.mjs`
- `backend/api/app.ts`
- `test/tenancy-http.test.mjs`
- browser fixtures, only if they start the server themselves

**Scope:** M

### Task 11: Worker visits every ready tenant

**Description:** Each round, `assurance-worker.mjs` lists the tenants that are `ACTIVE` + `READY` and runs
`workOnce` inside each tenant's context. A tenant the gate refuses is skipped and logged by its slug. The
grant template gives the worker read access to `platform.tenants` and use of the tenant schemas.

**Acceptance criteria:**
- [x] With two tenants each holding a queued run, one `--once` round processes both, each in its own
      schema.
- [x] No run is ever claimed under the other tenant's context.
- [x] An out-of-date tenant is skipped and named in the log, and the others are still processed.

**Verification:** `focused` on `test/tenancy-postgres.test.mjs`; then `check`, `pg`.

**Dependencies:** Task 9

**Files:**
- `backend/scripts/assurance-worker.mjs`
- `backend/server/tenancy/registry.mjs`
- `backend/ops/assurance-permissions.sql`
- `test/tenancy-postgres.test.mjs`

**Scope:** M

### Task 12: Operator scripts take `--tenant`

**Description:** `accounts`, `pr-assurance-reset` and `migrate:pr-assurance` take `--tenant <slug>`.
`docs/accounts.md` is updated to match.

**Acceptance criteria:**
- [x] With one tenant, `--tenant` is optional. With more than one, it is required (`TENANT_REQUIRED`).
      An unknown tenant is refused.

**Verification:** `focused` on the scripts' tests; then `check`.

**Dependencies:** Task 5

**Files:**
- `backend/scripts/accounts.mjs`
- `backend/scripts/pr-assurance-reset.mjs`
- `backend/scripts/migrate-pr-assurance.mjs`
- `docs/accounts.md`
- the scripts' tests

**Scope:** M

### Task 13: Webhooks land in `QIVVERA_WEBHOOK_TENANT`

**Description:** The webhook endpoint stores deliveries only in the configured tenant. If webhooks are
enabled and no tenant is named, the server refuses to start.

**Acceptance criteria:**
- [x] Deliveries land only in that tenant's schema, and duplicate detection is unchanged.
- [x] Enabled webhooks with no tenant named stop startup.

**Verification:** `focused` on `test/webhook-postgres.test.mjs`; then `check`.

**Dependencies:** Task 10

**Files:**
- `backend/server/config.mjs`, or the intake configuration
- `backend/api/endpoints/github/receive-webhook.ts`
- `test/webhook-postgres.test.mjs`

**Scope:** S

### Checkpoint C: every entry point names its tenant
- [x] Tasks 8–13 committed; `check`, `pg` and `browser` green. Review with the user.

---

## Phase 4: Lock it down and hand over

### Task 14: Fail closed

**Description:** Remove the temporary fallback to `public`. A handle with no tenant now throws
`TENANT_CONTEXT_REQUIRED` before any SQL. The operations tools default to every tenant instead of
`public`.

**Acceptance criteria:**
- [x] A query with no tenant fails before any SQL runs.
- [x] The full suite is still green, which proves no caller still relies on `public`.

**Verification:** `check`, `pg`, `browser`.

**Dependencies:** Checkpoint C

**Files:**
- `backend/server/workflow-store.mjs`
- `backend/server/operations/common.mjs`
- `test/tenancy-postgres.test.mjs`

**Scope:** S

### Task 15: Grant templates and the operator guide

**Description:** Each `backend/ops/*-permissions.sql` template gains `GRANT USAGE ON SCHEMA tenant_<slug>`.
`docs/tenancy.md` explains how to:
- create a tenant;
- run `migrate`;
- move the Neon data (`pg_dump`, then `pg_restore --no-owner --no-acl`, then `adopt-public vendorpay`, then
  the checks);
- rehearse first;
- undo.

**Acceptance criteria:**
- [ ] The permission audit passes for a tenant schema set up with the templates.
- [ ] The user has read and agreed the guide.

**Verification:** `focused` on `test/operations-postgres.test.mjs`; the user reviews the guide.

**Dependencies:** Task 14

**Files:**
- `backend/ops/*-permissions.sql` (seven files, one line each)
- `docs/tenancy.md`

**Scope:** S

### Task 16: Full gate and engineering report

**Description:** Run every gate and record the exact commit. Then mark the spec as implemented and update
`docs/blueprint/PLAN.md`.

**Acceptance criteria:**
- [ ] All of these are green:
  - `check`;
  - `pg`;
  - `browser`;
  - `npm run demo:assurance`, `npm run demo:resolution` and `npm run demo:generalization`;
  - `engineering`.
- [ ] Spec success criteria 1–11 are each recorded as met, with the evidence.
- [ ] The report says plainly that nothing has been run against Neon or a live database.

**Verification:** the commands above.

**Dependencies:** Task 15

**Files:**
- `spec/platform/SPEC-tenancy-foundation.md`
- `docs/blueprint/PLAN.md`

**Scope:** S

### Checkpoint D: complete
- [ ] Every success criterion met and recorded. Review with the user before `tenant-auth` begins.
