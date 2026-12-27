import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/frozen-sets/:setId/coverage — { requestKey, roundId, aiConfirmed, trial }: checks which accepted obligations the
 * automation repository's scripts and the Xray test cases already cover. Author on the application, after the latest policy
 * check was submitted (a trial when it stopped). 202 with the check; 200 when the same request key was already used.
 * 409 POLICY_CHECK_NOT_FINISHED, ROUND_CHANGED, TRIAL_REQUIRED, NOT_A_TRIAL, CHECK_RUNNING, SET_INTEGRITY_FAILED,
 * NOTHING_TO_VERIFY, AUTOMATION_NOT_CONFIGURED, OPENROUTER_NOT_CONFIGURED; 503 AGENTS_NOT_CONFIGURED.
 */
export const startCoverage = defineEndpoint({
  params: idParams('setId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    const outcome = await evaluation!.startCoverage(params.setId, await readBody(), session);
    return outcome.replayed ? reply({ check: outcome.check, replayed: true }) : reply({ check: outcome.check }, 202);
  }
});
