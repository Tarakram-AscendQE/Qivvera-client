import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * GET /api/evaluations/:evaluationId/review — the evaluation's obligations for review: details, the facts behind each,
 * their exact quotes and evidence, the latest decision, validation flags and dropped candidates. Any role on the
 * application.
 */
export const getReview = defineEndpoint({
  params: idParams('evaluationId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.reviewView(params.evaluationId, session));
  }
});
