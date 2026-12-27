import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** GET /api/frozen-sets/:setId/coverage — every coverage check of the set, with its items. Any role on the application. */
export const getCoverage = defineEndpoint({
  params: idParams('setId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.coverage(params.setId, session));
  }
});
