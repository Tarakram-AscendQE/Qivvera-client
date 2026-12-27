import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** GET /api/frozen-sets/:setId/plans — the latest verification plan, its earlier versions, and what this person may do. Any role. */
export const getPlans = defineEndpoint({
  params: idParams('setId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.verificationPlans(params.setId, session));
  }
});
