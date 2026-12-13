# Handoff package: myDiya platform → new project

This folder holds everything needed to rebuild myDiya-AI's platform layer (three services, multi-tenancy, authentication, authorization, agent integration, AWS) in another repository.

| File | For | What it is |
|---|---|---|
| `BLUEPRINT.md` | The coding agent and you | The specification: how myDiya works ("Reference"), what to build ("Build"), the problems not to copy, and the reference files to read |
| `KICKOFF_PROMPT.md` | The coding agent | The prompt to paste in the first session. The agent surveys the repository, writes `PLAN.md`, asks you the open decisions, and then builds in 8 phases |
| `CLAUDE_MD_RULES.md` | The coding agent, every session | Rules to paste into the new repository's `CLAUDE.md` so they still apply after the first session |

## How to hand it over

1. Copy this folder into the new repository as `docs/blueprint/` and commit it.
2. Paste the block from `CLAUDE_MD_RULES.md` into that repository's `CLAUDE.md`.
3. Open Claude Code in that repository and paste the prompt from `KICKOFF_PROMPT.md`.
4. Read the `PLAN.md` it writes, answer the open decisions, then let it start Phase 0.
5. Review one pull request per phase. Check that the phase's acceptance tests exist and pass. For Phase 3, read the cross-tenant tests yourself.

The reference paths in `BLUEPRINT.md` point into `/home/ascendqe-008/Desktop/myDiya-AI/`. They work when Claude Code runs on this machine. Elsewhere (a teammate's laptop, the cloud), the blueprint still stands on its own, but the agent cannot open the reference code.

## Decisions you have to make

The agent will ask, but you'll answer faster if you have thought about them first:

1. **Identity:** your own passwords and JWTs (simplest, closest to myDiya), or Cognito as the real login (MFA and SSO later). myDiya does a mix of both, which is the one option not to copy.
2. **Tenancy:** schema-per-tenant (myDiya: strong isolation, one migration per tenant), or a shared schema with `tenant_id` + row-level security (simpler beyond a few hundred tenants).
3. **Hierarchy:** does the new domain need the Org level, and which roles does it need?
4. **Role inheritance:** does a tenant admin automatically pass org and project checks? Does an org admin pass checks on the org's projects?
5. **Data access:** raw SQL, a query builder (Kysely or Drizzle) or Prisma. Pick one; myDiya ended up with two.
6. **LLM keys:** each project brings its own key (myDiya), one platform key, or both.
7. **AWS layout:** separate accounts per environment or one account; CDK or Terraform.

## Things to understand as the developer

You don't need to write all of this yourself, but you need to understand it well enough to review the agent's work:

- **Postgres schemas and search paths.** How one database holds many schemas, why schema names cannot be bound parameters (so they must be validated), and how a migration runner walks every tenant schema.
- **Cookie-based JWT auth.** Access vs refresh tokens, rotation and reuse detection, httpOnly/Secure/SameSite, why `SameSite=None` needs CSRF protection, and why the Next.js middleware check is a convenience, not security.
- **Scoped RBAC.** A role is a (role, scope) pair. Every check answers "may this user do this action on *this* org or project", not just "is this user an admin".
- **Service-to-service trust.** The agents service believes whatever tenant context the backend sends, so the backend has to be right, and the agents service must never be reachable from outside.
- **LangGraph basics.** Threads, checkpointers, `interrupt` and resume (human-in-the-loop), sub-graphs. Plus deepagents' supervisor + sub-agent pattern.
- **Async turns.** The backend gets `202` at once, events stream over socket.io, and the turn closes with a "settled" callback. Plus what happens when either service restarts mid-turn.
- **AWS.** ECS Fargate services and task definitions, ALB target groups and health checks, task roles vs execution roles, Secrets Manager → ECS `secrets`, GitHub OIDC deploy roles, Amplify for Next.js, RDS connection limits.

## What I couldn't confirm from the repository

How Redis is hosted on AWS, how the backend reaches the agents service in AWS, how tenant subdomains resolve in DNS (the Route 53 helper exists but nothing calls it), the VPC subnet layout and RDS sizing. None of these are in code. Check the AWS console, or ask whoever set up `mydiya-cluster`.
