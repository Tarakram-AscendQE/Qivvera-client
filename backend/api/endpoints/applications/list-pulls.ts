import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * GET /api/applications/:applicationId/pulls — the development repository's open pull requests, each with its status
 * for its current head commit, and the application's changes to evaluate them for. Any role on the application.
 */
export const listPulls = defineEndpoint({
  params: idParams('applicationId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.listPulls(params.applicationId, session));
  }
});
