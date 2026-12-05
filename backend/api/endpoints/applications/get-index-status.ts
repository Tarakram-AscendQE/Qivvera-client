import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * GET /api/applications/:applicationId/index-status — the latest index run of each source (code graph, policy
 * graph, API description, Jira, Xray) and the last 20 runs, with how each ended. Any role on the application.
 */
export const getIndexStatus = defineEndpoint({
  params: idParams('applicationId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.indexStatus(params.applicationId, session));
  }
});
