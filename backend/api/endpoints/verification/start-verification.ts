import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/frozen-sets/:setId/verification — { requestKey, digest, aiConfirmed }: starts round 1 of the set's verification
 * (policy mapping). Author on the application. 202 with the round; 200 when the same request key was already used.
 * 409 ROUND_OPEN, VERIFICATION_STARTED, SET_DIGEST_MISMATCH, SET_INTEGRITY_FAILED, NOTHING_TO_VERIFY, POLICIES_NOT_CONFIGURED,
 * OPENROUTER_NOT_CONFIGURED; 503 AGENTS_NOT_CONFIGURED.
 */
export const startVerification = defineEndpoint({
  params: idParams('setId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    const outcome = await evaluation!.startVerification(params.setId, await readBody(), session);
    return outcome.replayed ? reply({ round: outcome.round, replayed: true }) : reply({ round: outcome.round }, 202);
  }
});
