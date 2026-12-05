import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/applications/:applicationId/changes — captures a change from the form ({ form }) or a Jira preview
 * ({ previewId }) with its details, in one transaction. A preview is checked against Jira again first (409 if the
 * issue changed). Confirming the same preview again answers 200 with the change it created. Author on the application.
 */
export const captureChange = defineEndpoint({
  params: idParams('applicationId'),
  async handle({ services: { evaluation, repository }, params, session, readBody }) {
    const outcome = await evaluation!.captureChange(params.applicationId, await readBody(), session, repository.createChange.bind(repository));
    if ('replayed' in outcome) return reply({ change: await repository.getChange(outcome.changeId), replayed: true });
    return reply(outcome, 201);
  }
});
