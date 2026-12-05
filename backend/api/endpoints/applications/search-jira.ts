import { InputError } from '../../common/errors.js';
import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * GET /api/applications/:applicationId/jira/issues?q=... — up to 20 issues of the application's Jira projects
 * (an issue key, or words in the issue text), to choose one to import. Author on the application. Rate-limited.
 */
export const searchJira = defineEndpoint({
  params: idParams('applicationId'),
  query(search) {
    for (const key of search.keys()) if (key !== 'q') throw new InputError('UNSUPPORTED_QUERY', 'Only q is supported.');
    return { q: search.get('q') ?? '' };
  },
  async handle({ services: { evaluation }, params, query, session }) {
    return reply(await evaluation!.searchJira(params.applicationId, query.q, session));
  }
});
