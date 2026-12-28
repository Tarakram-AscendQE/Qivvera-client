import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** GET /api/applications/:applicationId/start-steps — how Qivvera installs and starts this application for a test run, or why it cannot. Any role. */
export const getStartSteps = defineEndpoint({
  params: idParams('applicationId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.startSteps(params.applicationId, session));
  }
});
