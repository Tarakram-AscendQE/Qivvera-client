import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/applications/:applicationId/changes/jira-preview — reads one Jira issue into the change Qivvera would
 * create. Only the person who asked can confirm it, within ten minutes. Saves nothing else. Author on the application.
 */
export const previewJiraChange = defineEndpoint({
  params: idParams('applicationId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    return reply(await evaluation!.previewJira(params.applicationId, await readBody(), session), 201);
  }
});
