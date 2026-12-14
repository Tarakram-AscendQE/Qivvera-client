import { InputError } from '../../common/errors.js';
import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * GET /api/applications/:applicationId/jira/issues?q=...[&source=jira] — up to 20 issues to choose one to import
 * (an issue key, or words in the issue). The application's index answers first; live Jira answers when the index has
 * nothing, or when source=jira asks for it directly. Author on the application. Rate-limited.
 */
export const searchJira = defineEndpoint({
  params: idParams('applicationId'),
  query(search) {
    for (const key of search.keys()) if (key !== 'q' && key !== 'source') throw new InputError('UNSUPPORTED_QUERY', 'Only q is supported.');
    const sources = search.getAll('source');
    if (sources.length > 1 || (sources.length === 1 && sources[0] !== 'jira')) throw new InputError('INVALID_FIELD', 'Source: the only value is jira.');
    return { q: search.get('q') ?? '', source: sources.length ? ('JIRA' as const) : undefined };
  },
  async handle({ services: { evaluation }, params, query, session }) {
    return reply(await evaluation!.searchJira(params.applicationId, query.q, session, { source: query.source }));
  }
});
