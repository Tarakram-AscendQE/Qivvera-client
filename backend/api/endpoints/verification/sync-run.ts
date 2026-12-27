import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/verification-runs/:runId/sync — {}: Qivvera asks GitHub how the run is doing and stores what it reads there. Any role.
 * It takes no status and no evidence. 200 with the run, and `notice` when GitHub could not be read.
 */
export const syncRun = defineEndpoint({
  params: idParams('runId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    return reply(await evaluation!.syncVerificationRun(params.runId, await readBody(), session));
  }
});
