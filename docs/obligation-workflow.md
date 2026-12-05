# Obligation workflow: what is built

For: developers and operators. Spec: `spec/obligation-workflow/`. Progress: `tasks/obligation-workflow/todo.md`.

## Switching it on

| Setting | Meaning |
|---|---|
| `QIVVERA_OBLIGATION_WORKFLOW_ENABLED=true` | Adds the registration routes; `/api/workspace` reports `capabilities.obligationWorkflow` |
| `QIVVERA_CREDENTIAL_KEY` | 32 random bytes, base64. Encrypts every integration secret (the same key as PR assurance). Without it, registration answers 503 `CREDENTIAL_KEY_NOT_CONFIGURED`. |
| `QIVVERA_EMBEDDING_MODEL` | Optional, default `text-embedding-3-small`. Recorded with the embedding consent. |

**Every environment running this build needs `npm run migrate` first.** The tenant schema check now includes the
obligation-workflow add-on (`evaluation_migrations`), so an unmigrated tenant answers 503
`TENANT_SCHEMA_OUT_OF_DATE`. This applies even with the feature switched off.

## Registration (built)

1. `POST /api/registrations/check` with the six integrations checks each one live and saves nothing:
   - development, policies and automation repositories, each with its own PAT;
   - Jira Cloud;
   - Xray Cloud;
   - OpenRouter.
2. `POST /api/registrations` checks again. Only if all six pass does it save, in one transaction:
   - the application;
   - each integration, with its secret encrypted;
   - the registrant's Author role;
   - the embedding consent, if given.
3. `GET`/`PATCH /api/applications/:id/integrations` read the status (never secrets) or replace some integrations.

Security rules, each covered by tests (`test/integrations.test.mjs`, `test/evaluation-*.test.mjs`):
- **Fixed hosts:** `api.github.com`, `<name>.atlassian.net` only, `[region.]xray.cloud.getxray.app` and
  `openrouter.ai`. Redirects are refused, and every request has a timeout and a response size cap. A typed Jira
  address that is anything else is refused before any request.
- **Secrets:** AES-256-GCM, bound to the application and the integration kind. They are never returned, logged,
  exported or written to activity. The Xray client ID is shown only by its last four characters.
- **Rate limit:** checks call outside services, so they are limited to 20 per user per 10 minutes, across check,
  register and update.
- **Roles:** reads need a role on the application, and changes need Author on it. An archived application can't
  be changed.
- **Tenants:** another tenant's application id answers 404, including through `start.mjs`.

## Not built yet

Change capture, PR evaluation, indexing (Neo4j and pgvector), the agents, review and the frozen set. See the
capability map.
