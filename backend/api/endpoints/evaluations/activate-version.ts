import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/evaluations/:evaluationId/activate — makes this version the active one ({ expectedActiveId }: the version the page
 * showed as active, or null). Author on the application. 409 when the active one changed meanwhile or was already sent for review.
 */
export const activateVersion = defineEndpoint({
  params: idParams('evaluationId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    return reply(await evaluation!.activateVersion(params.evaluationId, await readBody(), session));
  }
});
