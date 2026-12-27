import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** GET /api/verification-runs/:runId — one test run with its results. Any role. */
export const getRun = defineEndpoint({
  params: idParams('runId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.verificationRun(params.runId, session));
  }
});
