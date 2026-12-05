import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** GET /api/evaluations/:evaluationId — the evaluation, its pinned commit and its steps. Any role on the application. */
export const getEvaluation = defineEndpoint({
  params: idParams('evaluationId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.getEvaluation(params.evaluationId, session));
  }
});
