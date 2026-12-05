import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** POST /api/evaluations/:evaluationId/cancel — stops an evaluation that is not final. Author on the application. */
export const cancelEvaluation = defineEndpoint({
  params: idParams('evaluationId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.cancelEvaluation(params.evaluationId, session));
  }
});
