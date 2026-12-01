# Implementation Plan: tenancy-foundation

Source spec: [spec/platform/SPEC-tenancy-foundation.md](../../spec/platform/SPEC-tenancy-foundation.md)
(approved 2026-11-30). Task details: [tenancy-foundation-todo.md](tenancy-foundation-todo.md).

Status: **done on 2026-12-01**: all 16 tasks and checkpoints A–D, verified on commit `53d5f58`.
Approved by the user on 2026-11-30, including the three implementation decisions below.
On 2026-12-01 the user said to start now and leave Vercel alone. No task changes hosting, and the Vercel
entry `api/index.mjs` keeps working (Task 10 only makes it name its tenant). The `AGENTS.md` update still
waits for the founder.

Branch: `feat/platform-tenancy`. Commit each verified task locally. Never push.

## Overview

Every customer gets its own PostgreSQL schema (`tenant_<name>`), and a `platform` schema lists them.
Today's data, copied from Neon, becomes `tenant_vendorpay`. The work is 16 small tasks:
- every task leaves all existing suites green;
- the riskiest step, the rename of today's data, comes early (Task 4);
- the safety net, "no tenant means no query", is switched on near the end (Task 14), once every caller
  names its tenant.

## Implementation decisions (confirmed by the user, 2026-11-30)

These follow from the approved spec but weren't asked about directly:

1. **Temporary fallback to `public` until Task 14.** Until every caller names its tenant, a database
   handle with no tenant keeps today's behaviour. Without this, the existing suites would be red from
   Task 1 to Task 13. Task 14 removes the fallback, and the full suite must still pass, which proves
   nothing relies on `public` any more.
2. **`npm run migrate` carries on past a broken tenant.** It migrates the others, lists the failures and
   exits with an error. This matches T6: one customer's problem doesn't block the rest.
3. **`pg_restore --no-owner --no-acl` for the Neon copy.** Neon's own database roles don't exist in our
   PostgreSQL, so ownership and grants are set by us, not copied.

## Other design choices (from the spec, made concrete)

- **Two ways to name a tenant.** Scripts and tests open a handle fixed to one schema:
  `openDatabase({ schema })`. The web server and the worker set it per request or per round:
  `withTenant()`. If both are given and differ, the call fails with `TENANT_CONTEXT_CONFLICT`.
- **One list of tenant migrations and checks** (`tenancy/tenant-schema.mjs`). Today the list lives only
  in `backend/scripts/migrate.mjs`. It is shared by `migrate`, `tenants create` and the per-tenant gate,
  so the three can't disagree.
- **Repositories can skip their own schema check at open** (`deferSchemaCheck`). The server then checks
  each tenant through one gate, which is what lets T6 refuse one tenant and keep the rest working.
- **Both server entry points change.** These are `backend/server/start.mjs` and the Vercel entry
  `api/index.mjs`. Removing the Vercel entry belongs to the `hosting` module.

## Dependency graph

```
1 tenant context + schema switch
├── 2 platform schema + tenant registry
│   ├── 3 operations tools take a schema ──┐
│   │                                       └── 4 adopt-public / release-public      ◄ Checkpoint A
│   └── 5 shared migrations + provisioning + tenants create
│       ├── 6 migrate visits every tenant
│       ├── 7 test harness runs in a tenant schema                             ◄ Checkpoint B
│       │   └── 8–9 per-tenant gate + deferred repository checks
│       │       ├── 10 web server serves QIVVERA_TENANT ── 13 webhooks tenant
│       │       └── 11 worker visits every tenant
│       └── 12 scripts take --tenant                                           ◄ Checkpoint C
└── 14 fail closed ── 15 grant templates + operator guide ── 16 full gate      ◄ Checkpoint D
```

## Task list

### Phase 1: Foundation and the riskiest step
- [x] Task 1: Tenant context and the schema switch in `transaction()`
- [x] Task 2: Platform schema and tenant registry
- [x] Task 3: Operations tools take a schema
- [x] Task 4: `adopt-public` / `release-public`, proven on a real `pg_dump` / `pg_restore` copy

### Checkpoint A: adoption proven
- [x] Adoption keeps every row, digest and ledger; undo restores the original; review with the user

### Phase 2: Tenants everywhere in the data layer
- [x] Task 5: Shared tenant migrations, provisioning and `tenants create` / `list`
- [x] Task 6: `npm run migrate` visits the platform schema and every tenant
- [x] Task 7: Every test suite runs inside a tenant schema

### Checkpoint B: existing behaviour inside a tenant
- [x] Every PostgreSQL suite and all 8 browser suites pass with unchanged assertions; review with the user

### Phase 3: Server, worker, scripts, webhooks
- [x] Task 8: Per-tenant gate; workflow and accounts repositories can defer their check
- [x] Task 9: Assurance, resolution, intake and PR-assurance repositories can defer their check
- [x] Task 10: Web server serves the tenant named by `QIVVERA_TENANT`; out-of-date tenant gets 503
- [x] Task 11: Worker visits every ready tenant
- [x] Task 12: Operator scripts take `--tenant`
- [x] Task 13: Webhooks land in `QIVVERA_WEBHOOK_TENANT`

### Checkpoint C: every entry point names its tenant
- [x] All suites green; review with the user

### Phase 4: Lock it down and hand over
- [x] Task 14: Fail closed: no tenant means no query
- [x] Task 15: Grant templates and the operator guide `docs/tenancy.md`
- [x] Task 16: Full gate and engineering report

### Checkpoint D: complete
- [x] Spec success criteria 1–11 met and recorded; spec and PLAN.md updated

## Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Renaming `public` fails on the restored copy (ownership after `pg_restore`) | High | Task 4 tests the real dump/restore path first. If it fails, stop and ask the user. The fallback is spec option "leave tenant #1 in `public`". |
| Some caller still reaches `public` unnoticed | High | Task 14 removes the fallback and the whole suite must stay green. The new `public` stays empty, and nobody can create tables in it. |
| The worker's database role lacks rights on the platform or tenant schemas | Medium | Grant template updated (Tasks 11, 15). The permission audit checks it. |
| Database-wide advisory locks make tenants wait for each other | Low | Accepted (spec A4). Per-tenant lock keys are deferred. |
| Too many connections | Low | Schema-per-tenant shares today's six pools; nothing multiplies. |
| Browser suites need Node 22 and `.venv-browser` on `PATH` | Low | Written into each task's verification. |
| Implementation starts before the founder agrees | — | The user gave the go-ahead on 2026-12-01. Hosting stays untouched until the founder agrees. |

## Parallelization

Mostly sequential, because every task touches the shared database layer. After Checkpoint B, Tasks 11
and 12 are independent of each other and of Task 10.

## Open questions

None for planning. The `AGENTS.md` update waits for the founder's agreement.
