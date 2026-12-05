# Implementation Plan: Change to Frozen Obligation Set

Source spec: [spec/obligation-workflow/](../../spec/obligation-workflow/ARCHITECTURE.md) (V2: ARCHITECTURE.md,
DATA-MODEL.md, capability-map.md). Decisions: [PLAN.md](../../docs/blueprint/PLAN.md) P-13 to P-27.
Branch: `feat/obligation-workflow`. Task list: [todo.md](todo.md).

## Overview

We build the workflow one vertical slice at a time, in the capability map's order. The non-AI slices come first:
local infrastructure, then application registration, then change capture. After change capture there is a
checkpoint and a report to the user. The Python agents service, indexing and agents come only after that check-in,
and run on real data only once Q7 is answered (P-27).

## Architecture decisions for the build

- **New tables** come in an add-on module with its own ledger, `backend/server/evaluation/` with
  `evaluation_migrations`, as PR assurance does. Nothing is added under `backend/migrations/`, whose paths are part
  of verifier digests.
- **Column conventions** follow the codebase: ISO `TEXT` timestamps, and hashed JSON stored as `TEXT` plus a digest.
- **Secrets** reuse `credentials.mjs` with a new sealer whose authenticated data is
  `qivvera-integration:v1:<applicationId>:<kind>`. The existing GitHub-token sealer and its authenticated data are
  untouched.
- **Outbound checks** use fixed hosts (`api.github.com`, `<site>.atlassian.net`, `xray.cloud.getxray.app`, OpenRouter)
  with `redirect: 'error'`, a timeout and injected `fetch` in tests. The check endpoint is rate-limited per user.
- **Application roles** (P-25): the registrant becomes Author; other roles come from the CLI; nobody grants roles to
  themselves. Existing routes keep their workspace-role checks.
- **Today's PR-assurance registration** (`createApplication` → `prepareConnection`) keeps working exactly as now.
- **Node 22** for all checks:
  `PATH="$HOME/.nvm/versions/node/v22.23.5/bin:$PWD/.venv-browser/bin:$PATH"`.

## Task list

### Phase 0: Foundation
- [x] T0 Spec, plan and decisions committed on `feat/obligation-workflow`
- [x] T1 Local Docker: pgvector PostgreSQL (copy of `qivvera`), Neo4j for `vendorpay`, `.env.local` updated, `npm run migrate` green

### Phase 1: Application registration (`app-registration`)
- [x] T2 Evaluation add-on schema v1: `application_integrations`, `application_roles`, `store_bindings`, `ai_processing_consents`. Ledger, tenant wiring, grants template, tests.
- [x] T3 Integration checks: GitHub ×3, Jira, Xray, OpenRouter. Fixed hosts, timeouts, no redirects, precise failure messages, tests with fake fetch.
- [x] T4 Integrations repository and endpoints: check (save nothing), save (re-check, one transaction, encrypted), read status (never secrets), registrant becomes Author. Cross-tenant and cross-application tests.
- [x] T5 Roles CLI: grant and revoke application roles, no self-grant, sessions end on change. Tests.
- [x] T6 Registration UI: wizard and access-check panel (accessible), browser suite.

### Checkpoint A: registration
- [x] `npm run check`, every PostgreSQL suite and every browser suite green under Node 22 (2026-12-05)
- [x] Report to the user

### Phase 2: Change capture (`change-capture`)
- [x] T7 Schema v2: `change_details`, `jira_import_previews`, `change_jira_imports`. Repository and tests.
- [x] T8 Jira read (search, get issue, field mapping) for import. Preview (actor-bound, expires) and confirm (atomic). Tests.
- [x] T9 Capture New Change UI (form and From Jira). Browser suite.

### Checkpoint B: report and check in before Phase 3
- [x] All gates green (2026-12-06: 1000 node, 221 frontend, 10/10 browser suites). The user said to continue phase by
  phase, then (P-28) to complete every phase without stopping for approval.

### Phase 3 onward
`pr-evaluation` → `indexing` (agents/ service, Neo4j, pgvector) → `agent-workflow` → `authority-review` → `frozen-set`.
Each gets its own task list in [todo.md](todo.md) when it starts.

## Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| The test image changes from Alpine to Debian (pgvector) and text sorting changes | Medium | Change it only when the first vector table lands, then run every PostgreSQL suite |
| An author types a Jira URL pointing at an internal host (server-side request forgery) | High | Only `https://<name>.atlassian.net` is accepted. No redirects. |
| Credentials could leak | High | Encrypted at rest. Never returned or logged. Tests check responses and logs. |
| Copying the local data loses something | Medium | Dump and restore with a row-count check. The old container stays as a backup. |
| Work is long and spans sessions | Medium | One commit per verified task, and this plan and todo.md kept current |

## Open questions

- Q4 Neo4j volumes on AWS · Q5 single-authority applications · Q6 freeze rule · Q7 customer data to external AI ·
  Q8 Jira/Xray Cloud only · Q9 founder sign-off. See ARCHITECTURE.md.
