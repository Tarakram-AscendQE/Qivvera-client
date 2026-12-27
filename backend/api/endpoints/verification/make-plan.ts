import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/frozen-sets/:setId/plans — { requestKey, coverageCheckId }: makes the verification plan from the latest coverage
 * check done with AI. Author on the application. 201 with the plan; 200 when the same request key was already used.
 * 409 NO_COVERAGE_CHECK, COVERAGE_CHANGED, TEST_LIST_NOT_RECORDED, PLAN_EXISTS, PLAN_STALE, SET_INTEGRITY_FAILED.
 */
export const makePlan = defineEndpoint({
  params: idParams('setId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    const outcome = await evaluation!.makeVerificationPlan(params.setId, await readBody(), session);
    return outcome.replayed ? reply({ plan: outcome.plan, replayed: true }) : reply({ plan: outcome.plan }, 201);
  }
});
