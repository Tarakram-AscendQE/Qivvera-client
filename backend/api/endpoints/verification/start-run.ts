import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/plans/:planId/runs — { requestKey, digest }: runs the tests of the approved plan the page showed. Author. Both
 * repositories' latest commits are read first, then the run is stored and waits for Qivvera's execution worker. 201 with the run; 200 when
 * the same request key was already used. 409 PLAN_CHANGED, PLAN_STALE, PLAN_NOT_APPROVED, NO_TEST_TO_RUN, TOO_MANY_TESTS,
 * START_STEPS_MISSING, START_STEPS_INVALID, START_STEPS_DAMAGED, RUN_ACTIVE.
 */
export const startRun = defineEndpoint({
  params: idParams('planId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    const { replayed, run } = await evaluation!.startVerificationRun(params.planId, await readBody(), session);
    return replayed ? reply({ run, replayed: true }) : reply({ run }, 201);
  }
});
