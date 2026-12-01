# Capability Map: Qivvera platform layer

Approved by the user on 2026-11-30.

**Plan only for now.** No code until the founder agrees to the change of direction and `AGENTS.md` is
updated (it still says "preserve the working Vercel/PostgreSQL direction; do not rebuild the product").

- Decisions: [docs/blueprint/PLAN.md](../../docs/blueprint/PLAN.md)
- Specification source: [docs/blueprint/BLUEPRINT.md](../../docs/blueprint/BLUEPRINT.md). myDiya-AI is reference only.

| Module id | Responsibility | Depends on |
|---|---|---|
| tenancy-foundation | A `platform` area for tenants and platform admins. One PostgreSQL schema per tenant. One migration runner for every schema. Today's data becomes tenant #1 without rewriting evidence or history. | — |
| tenant-auth | Sign-in by tenant address and platform-admin sign-in. Sessions belong to one tenant. Keeps Qivvera's scrypt, database sessions, cookie and CSRF. | tenancy-foundation |
| hierarchy-access | Orgs, projects (each holding applications) and role assignments at every level. One permission function with one check per level. Tenant onboarding and invitations. | tenant-auth |
| admin-ui | Admin screens and the project picker in the React app. | hierarchy-access |
| agents-service | Python 3.12 + FastAPI + LangGraph service, with Qivvera's AI safety rules rebuilt in Python. | — (can be built in parallel) |
| agents-contract | Backend ↔ agents HTTP contract with a service token. socket.io live updates to the browser. | hierarchy-access, agents-service |
| hosting | AWS deployment, like myDiya's: ECS for the backend and agents, Amplify for the frontend (P-12), RDS, infrastructure as code. | all of the above |

**Build order:** tenancy-foundation → tenant-auth → hierarchy-access → admin-ui. agents-service is built in
parallel. Then agents-contract → hosting.

Each module gets one spec in this folder, named `SPEC-<module id>.md`, and one pull request per phase.

## Deferred (planned, not built now)

| Item | Why deferred |
|---|---|
| Redis | User decision: add it when a real need appears. |
| Cognito, SSO, MFA | Qivvera keeps its own sign-in (decision P-06). |
| Vector database, PII redaction (Vault + Presidio) | The blueprint adds these only if the domain needs them. |

## Specs

- [SPEC-tenancy-foundation.md](SPEC-tenancy-foundation.md): implemented 2026-12-01 (commit `53d5f58`).
- tenant-auth, hierarchy-access, admin-ui, agents-service, agents-contract, hosting: not specified yet.
