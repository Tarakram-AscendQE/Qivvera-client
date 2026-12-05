import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/applications/:applicationId/index — asks the agents service for an indexing pass ({ targets? }: some of
 * CODE_GRAPH, POLICY_GRAPH, API_DOCS, JIRA, XRAY; all by default). 202 when accepted; the runs then appear in
 * index-status. Author on the application. 503 AGENTS_NOT_CONFIGURED when the deployment has no agents service.
 */
export const requestIndex = defineEndpoint({
  params: idParams('applicationId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    return reply(await evaluation!.requestIndex(params.applicationId, await readBody(), session, 'MANUAL'), 202);
  }
});
