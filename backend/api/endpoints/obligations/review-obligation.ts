import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';
import { refuseEvaluationObligation } from '../../common/evaluation-guard.js';

/** POST /api/obligations/:obligationId/review — submit, withdraw or decide a requirement review. */
export const reviewObligation = defineEndpoint({
  params: idParams('obligationId'),
  async handle({ services, params, session, readBody }) {
    await refuseEvaluationObligation(services, params.obligationId);
    return reply(await services.repository.transitionObligation(params.obligationId, await readBody(), session));
  }
});
