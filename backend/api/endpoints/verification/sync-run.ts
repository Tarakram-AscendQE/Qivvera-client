import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/verification-runs/:runId/sync — {}: how the run is now. A run that no worker holds any more is ended first, so it cannot block its
 * frozen set. Any role. It takes no status and no evidence: only the execution worker saves results. 200 with the run.
 */
export const syncRun = defineEndpoint({
  params: idParams('runId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    return reply(await evaluation!.syncVerificationRun(params.runId, await readBody(), session));
  }
});
