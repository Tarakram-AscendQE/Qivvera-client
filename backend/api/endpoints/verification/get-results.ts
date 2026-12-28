import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** GET /api/frozen-sets/:setId/results — the newest verification result with why it may be out of date, and the earlier ones. Any role. Writes nothing. */
export const getResults = defineEndpoint({
  params: idParams('setId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.verificationResults(params.setId, session));
  }
});
