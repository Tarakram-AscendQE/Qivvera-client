import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/evaluations/:evaluationId/activate — makes this generation the active one ({ expectedActiveId }: the generation the page
 * showed as active, or null). Author on the application. 409 when the active one changed meanwhile or was already sent for review.
 */
export const activateGeneration = defineEndpoint({
  params: idParams('evaluationId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    return reply(await evaluation!.activateGeneration(params.evaluationId, await readBody(), session));
  }
});
