# Todo: Change to Frozen Obligation Set

Plan: [plan.md](plan.md). One commit per task. Every check runs under Node 22.

## Phase 0: Foundation

- [x] **T0 Spec and plan committed**
  - Acceptance: `spec/obligation-workflow/*`, `docs/blueprint/PLAN.md` and `tasks/obligation-workflow/*` are committed
    on `feat/obligation-workflow`. No unrelated untracked file is staged.
  - Verify: `git show --stat HEAD`

- [x] **T1 Local Docker**
  - Acceptance:
    - `compose.dev.yml` runs `qivvera-pgvector` (127.0.0.1:5434) and `qivvera-neo4j-vendorpay` (127.0.0.1:7474/7687),
      with pinned images and passwords from git-ignored `.env.docker`.
    - The `qivvera` database is copied with the same row counts.
    - `.env.local` points there.
    - The unused `qivvera-postgres` container is removed. The old container is kept.
  - Verify: row counts match; `npm run migrate` reports platform and `vendorpay` current; Neo4j answers `RETURN 1`.
  - Files: `compose.dev.yml`, `docs/local-docker.md`

## Phase 1: Application registration

- [x] **T2 Evaluation add-on schema v1**
  - Acceptance:
    - The four tables are created by the add-on migration with its own ledger.
    - A tenant schema check fails while the add-on is missing.
    - The grants template exists and the permission audit passes.
  - Verify: new PostgreSQL test file plus `npm run check` (Node 22)
  - Files: `backend/server/evaluation/{migration.mjs,schema-v1.sql}`, `backend/server/tenancy/tenant-schema.mjs`,
    `backend/ops/evaluation-permissions.sql`, `test/evaluation-postgres.test.mjs`

- [x] **T3 Integration checks**
  - Acceptance:
    - Each kind is checked against its fixed host, with no redirects and a timeout.
    - A failure names the integration and the permission or field.
    - A secret never appears in errors.
  - Verify: `test/integrations.test.mjs` with fake fetch, including timeouts, 401/403/404, redirects, a bad Jira
    host and oversized input
  - Files: `backend/server/evaluation/integrations.mjs`, `test/integrations.test.mjs`

- [x] **T4 Integrations endpoints**
  - Acceptance:
    - Check saves nothing.
    - Save re-checks and saves everything in one transaction, encrypted, and grants the registrant Author.
    - GET returns status only.
    - Archived application → 409.
    - Another tenant's or application's data is invisible (404).
    - CSRF is required. The check endpoint is rate-limited.
  - Verify: `test/evaluation-http.test.mjs`
  - Files: `backend/api/endpoints/applications/{check-integrations,save-integrations,get-integrations}.ts`,
    `backend/api/routes.ts`, repository module

- [x] **T5 Roles CLI**
  - Acceptance:
    - `npm run accounts -- grant-app-role …` and `revoke-app-role` work.
    - Self-grant is refused.
    - The user's sessions end on any change.
  - Verify: tests

- [x] **T6 Registration UI**
  - Acceptance: matches prototype screen 1, keyboard and screen-reader friendly, and save stays disabled until every
    check passes.
  - Verify: `npm run build` plus a new browser suite

## Checkpoint A

- [x] `npm run check`, all PostgreSQL suites and `npm run test:browser` green (Node 22). Report.
  - 2026-12-05: 990 node tests, 217 frontend tests and 10/10 browser suites pass.
  - Recovery and adoption suites need PostgreSQL 17 client tools on PATH (see `docs/local-docker.md`).
  - `browser-workflow.py` failed once on a revision-history step, then passed 3/3 alone and in the next full run.
    It is intermittent and unrelated to these changes.

## Phase 2: Change capture

- [ ] **T7** Schema v2 for change capture
- [ ] **T8** Jira import: preview and confirm
- [ ] **T9** Capture New Change UI

## Checkpoint B

- [ ] Gates green. Developer summary to the user. Check in before Phase 3.
