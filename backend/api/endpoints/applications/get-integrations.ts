import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * GET /api/applications/:applicationId/integrations — each integration's status, when it was checked and its
 * non-secret details, plus the caller's roles on the application. Any role on the application; never a secret.
 */
export const getIntegrations = defineEndpoint({
  params: idParams('applicationId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.get(params.applicationId, session));
  }
});
