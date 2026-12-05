import { errorBody } from '../../common/errors.js';
import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';

/**
 * POST /api/registrations — registers an application with its integrations. Every integration is checked again
 * first; only when all pass are the application, its encrypted integrations, the registrant's AUTHOR role and the
 * optional embedding consent saved, in one transaction. Workspace Author.
 *
 * 201 { application, results } when saved. 400 INTEGRATION_CHECK_FAILED with the results when a check failed:
 * then nothing at all was saved.
 */
export const registerApplication = defineEndpoint({
  async handle({ services: { evaluation, repository }, session, readBody, requestId }) {
    const outcome = await evaluation!.register(await readBody(), session, repository.createApplication.bind(repository));
    if (!outcome.saved) return reply({ ...errorBody('INTEGRATION_CHECK_FAILED', 'One or more integrations failed their check. Nothing was saved.', requestId), results: outcome.results }, 400);
    return reply({ application: outcome.application, results: outcome.results }, 201);
  }
});
