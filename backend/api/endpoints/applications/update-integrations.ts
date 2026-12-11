import { errorBody } from '../../common/errors.js';
import { INTEGRATIONS_BODY_LIMIT } from '../../common/body.js';
import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * PATCH /api/applications/:applicationId/integrations — replaces some integrations (for example an expired
 * token). The sent ones are checked again; only when all pass are they saved. Author on the application; the
 * application must not be archived. 400 INTEGRATION_CHECK_FAILED with the results when a check failed.
 */
export const updateIntegrations = defineEndpoint({
  params: idParams('applicationId'),
  async handle({ services: { evaluation }, params, session, readBody, requestId }) {
    const outcome = await evaluation!.update(params.applicationId, await readBody(INTEGRATIONS_BODY_LIMIT), session);
    if (!outcome.saved) return reply({ ...errorBody('INTEGRATION_CHECK_FAILED', 'One or more integrations failed their check. Nothing was saved.', requestId), results: outcome.results }, 400);
    return reply({ results: outcome.results });
  }
});
