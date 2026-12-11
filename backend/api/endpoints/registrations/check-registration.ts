import { INTEGRATIONS_BODY_LIMIT } from '../../common/body.js';
import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';

/**
 * POST /api/registrations/check — checks every integration of a new application live (GitHub ×3, Jira, Xray,
 * OpenRouter) and saves nothing. Workspace Author. Rate-limited per user. 200 with one result per integration,
 * whether or not they passed; no result ever contains a secret.
 */
export const checkRegistration = defineEndpoint({
  async handle({ services: { evaluation }, session, readBody }) {
    return reply(await evaluation!.check(await readBody(INTEGRATIONS_BODY_LIMIT), session));
  }
});
