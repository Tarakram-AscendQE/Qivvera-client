import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/plans/:planId/runs — { requestKey, digest }: runs the tests of the approved plan the page showed. Author. Both
 * repositories' latest commits are read first, the run is stored, then GitHub is asked once. 201 with the run (`notice` when GitHub
 * did not answer); 200 when the same request key was already used. 409 PLAN_CHANGED, PLAN_STALE, PLAN_NOT_APPROVED, NO_TEST_TO_RUN,
 * TOO_MANY_TESTS, RUN_ACTIVE, WORKFLOW_MISSING, WORKFLOW_DISABLED.
 */
export const startRun = defineEndpoint({
  params: idParams('planId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    const { replayed, run, notice } = await evaluation!.startVerificationRun(params.planId, await readBody(), session);
    return replayed ? reply({ run, notice, replayed: true }) : reply({ run, notice }, 201);
  }
});
