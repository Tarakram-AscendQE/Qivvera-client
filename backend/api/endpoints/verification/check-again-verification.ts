import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/frozen-sets/:setId/verification/check-again — { requestKey, aiConfirmed }: starts the next round at the policies
 * repository's current head, after the latest one ended STOPPED or FAILED (or had no answer for 60 minutes). Author on the
 * application. 202 with the round; 200 when the same request key was already used. 409 ROUND_OPEN, VERIFICATION_NOT_STARTED,
 * VERIFICATION_PASSED, SET_INTEGRITY_FAILED, NOTHING_TO_VERIFY, POLICIES_NOT_CONFIGURED, OPENROUTER_NOT_CONFIGURED;
 * 503 AGENTS_NOT_CONFIGURED.
 */
export const checkAgainVerification = defineEndpoint({
  params: idParams('setId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    const outcome = await evaluation!.checkVerificationAgain(params.setId, await readBody(), session);
    return outcome.replayed ? reply({ round: outcome.round, replayed: true }) : reply({ round: outcome.round }, 202);
  }
});
