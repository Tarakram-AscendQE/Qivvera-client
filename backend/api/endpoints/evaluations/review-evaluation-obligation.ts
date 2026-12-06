import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/evaluations/:evaluationId/obligations/:obligationId/review — { action, version, rationale, criticality? }.
 * SUBMIT and WITHDRAW: Author on the application. ACCEPT (optionally with the authority's criticality), REJECT and
 * REQUEST_CLARIFICATION: Policy Authority on the application and an independent reviewer (today's rule), with a reason.
 */
export const reviewEvaluationObligation = defineEndpoint({
  params: idParams('evaluationId', 'obligationId'),
  async handle({ services: { evaluation, repository }, params, session, readBody }) {
    return reply(await evaluation!.reviewAct(params.evaluationId, params.obligationId, await readBody(), session, repository.transitionObligation.bind(repository)));
  }
});
