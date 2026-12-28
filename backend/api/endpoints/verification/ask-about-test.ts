import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/verification-results/:resultId/conflict-checks — { requestKey, obligationId, runId, path, line, aiConfirmed }: an Author has one
 * failed test compared with its obligation, as it was at the commit it ran at. Only a failure of the newest result that still counts, and only
 * with the AI confirmation. 202 with the comparison; 200 when the same request key was already used. 409 RESULT_CHANGED, NOT_AN_OPEN_FAILURE,
 * CONFLICT_KNOWN, CONFLICT_CHECK_RUNNING, CONFLICT_CHECK_DONE, OPENROUTER_NOT_CONFIGURED, AUTOMATION_CHANGED; 503 AGENTS_NOT_CONFIGURED.
 */
export const askAboutTest = defineEndpoint({
  params: idParams('resultId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    const outcome = await evaluation!.askAboutTest(params.resultId, await readBody(), session);
    return reply(outcome, outcome.replayed ? 200 : 202);
  }
});
