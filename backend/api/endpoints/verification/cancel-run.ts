import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/verification-runs/:runId/cancel — {}: an Author stops a run. One that waits ends at once. One that is going ends when its
 * worker has stopped; if the worker already has results, they are kept and the run is completed instead. 200 with the run. 409 RUN_ENDED.
 */
export const cancelRun = defineEndpoint({
  params: idParams('runId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    return reply(await evaluation!.cancelVerificationRun(params.runId, await readBody(), session));
  }
});
