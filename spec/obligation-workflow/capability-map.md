# Capability Map: Change to Frozen Obligation Set — V2

Status: **proposed, 2026-12-04. Awaiting approval.** V1 (2026-12-03) used a worker to collect context; the user
replaced it with agentic RAG. No code until the map, [ARCHITECTURE.md](ARCHITECTURE.md) and
[DATA-MODEL.md](DATA-MODEL.md) are approved and `AGENTS.md` is updated (Q9).

Workflow: application registration → change capture → PR selection → indexing (initial, then on every Evaluate) →
agent workflow → Policy Authority review → frozen obligation set.

## Modules

| Module id | Responsibility | Depends on |
|---|---|---|
| `app-registration` | Register an application: development, policies and automation repos (one PAT each), Jira, Xray, the OpenRouter key. Checks every credential before saving and stores each one encrypted. Application roles (P-13). Store bindings (pgvector + Neo4j). | — (current accounts and tenancy) |
| `change-capture` | **Capture New Change** by form or Jira import (preview, then confirm). | `app-registration` |
| `pr-evaluation` | Open PRs with status. **Evaluate** pins the head SHA, records the AI confirmation and starts a run. Progress screen (polling), cancel and resume. | `change-capture` |
| `indexing` | Agents service skeleton (FastAPI, service token). Neo4j container per tenant; code graph (tree-sitter → Neo4j, base + overlay), policy graph (YAML → Neo4j); per-tenant read-only PostgreSQL login with row-level security, pgvector collections (API endpoints, Jira stories, bugs, incidents, Xray tests). Full at registration, incremental on every Evaluate. | `app-registration` |
| `agent-workflow` | LangGraph fixed workflow (no orchestrator): Change Analyst (what changed and its impact, P-35) → four analysts in parallel (Business, Policy, Risk Historian, API Contract; Test Coverage is off, P-36) → Obligation Writer → code checks + Critic. Agents write their own read-only SQL and Cypher (P-23); every tool result goes to the evidence ledger; 2 retries per agent, 50 tool calls max (P-24). The backend publishes candidates as DRAFT obligations. | `pr-evaluation`, `indexing` |
| `authority-review` | Approve, reject (with reason), ask for clarification, add manually. Re-approval after edits, history, notifications. Built on today's obligation review. | `pr-evaluation` |
| `frozen-set` | Immutable, versioned set with head SHA, index versions, decisions and digest. | `authority-review` |

## Build order

```
app-registration → change-capture → pr-evaluation ─┬─► agent-workflow ◄── indexing ◄── app-registration
                                                   └─► authority-review → frozen-set
```

1. `app-registration`, then `change-capture` and `indexing` (they can run side by side), then `pr-evaluation`.
2. `agent-workflow` once `indexing` and `pr-evaluation` exist.
3. `authority-review` → `frozen-set` alongside step 2, tested with manually added obligations.

## Deferred

| Item | Why |
|---|---|
| Verification, test execution, disposition | After the frozen set |
| Automation repo code graph | User: later (P-21) |
| Languages other than TypeScript/JavaScript | MVP is TS/JS only |
| Customer-chosen vector DBs; Neo4j database per tenant | Designed for through `store_bindings`, not built now |
| socket.io live push | Polling first (D4) |
| Jira/Xray Server, Data Center | MVP uses the Cloud APIs |
| Writing back to GitHub or Jira | Read-only in the MVP |

## Specs

One spec per module, `SPEC-<module id>.md`, written after approval.

## Addendum V2.1 (approved 2026-12-15 with the recommended answers): three modules on top of `authority-review` and `frozen-set`

Requested by the owner after the manager's review of the existing flow. The evidence-backed flow stays as built; all
three modules are additive.

| Module id | Responsibility | Depends on |
|---|---|---|
| `speculated-obligations` | Agents may propose obligations they cannot support with evidence. They sit in their own review-page section, are never sent to the Policy Authority automatically, and an Author submits or dismisses each one. A submitted one keeps its speculative marking and the agent's reasoning through review and in the frozen set. | `agent-workflow`, `authority-review`, `frozen-set` |
| `obligation-quality` | A per-evaluation quality card (evidence strength computed by code, coverage of what the agents found, validation, review progress, speculation outcomes, open items), a strength badge per obligation, and a snapshot of the card inside the frozen set. If approved, the Writer also names which changed items each obligation addresses, checked by code (change coverage). | `authority-review`, `frozen-set`, `speculated-obligations` |
| `review-notifications` | Both directions of the review loop are announced: the proposing Author hears every accept or reject (written in the decision's own transaction), the Policy Authority keeps hearing every submit (with the speculative marking) and now also every withdrawal (owner decision 2026-12-15), and the header bell shows an unread count. Owns the new notification kinds. | `authority-review` |

Build order: `review-notifications` → `speculated-obligations` → `obligation-quality`. (Notifications are the smallest slice,
need nothing new, and give the next module its notification kinds. The card's evidence figures could ship earlier, but its
speculation figures need the speculation module, so one order keeps the contract in one place.)

Specs: [SPEC-review-notifications.md](SPEC-review-notifications.md), [SPEC-speculated-obligations.md](SPEC-speculated-obligations.md), [SPEC-obligation-quality.md](SPEC-obligation-quality.md).
Not in this addendum (deferred): re-evaluation of a pull request (next sprint), the manager's policy auto-link
(bucket A), change/impact/policy coverage, verification and disposition.
