import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** GET /api/frozen-sets/:setId/runs — the set's test runs, the latest with its results. Any role. Writes nothing and calls nobody. */
export const getRuns = defineEndpoint({
  params: idParams('setId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.verificationRuns(params.setId, session));
  }
});
