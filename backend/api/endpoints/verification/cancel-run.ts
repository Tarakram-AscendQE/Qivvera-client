import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/verification-runs/:runId/cancel — {}: an Author stops a run. GitHub is asked first: results that are already published
 * are kept, and the run is then completed instead. 200 with the run. 409 RUN_ENDED.
 */
export const cancelRun = defineEndpoint({
  params: idParams('runId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    return reply(await evaluation!.cancelVerificationRun(params.runId, await readBody(), session));
  }
});
