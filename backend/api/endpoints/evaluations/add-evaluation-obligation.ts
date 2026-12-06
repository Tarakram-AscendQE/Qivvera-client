import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/evaluations/:evaluationId/obligations — an obligation added by hand while the evaluation is in review
 * ({ title, statement, category, verificationIntent, acceptanceCriteria }). Author on the application. 201.
 */
export const addEvaluationObligation = defineEndpoint({
  params: idParams('evaluationId'),
  async handle({ services: { evaluation, repository }, params, session, readBody }) {
    return reply(await evaluation!.addManualObligation(params.evaluationId, await readBody(), session, repository.addGeneratedObligations.bind(repository)), 201);
  }
});
