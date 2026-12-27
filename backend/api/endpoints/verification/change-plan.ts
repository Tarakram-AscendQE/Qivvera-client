import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/plans/:planId/versions — { requestKey, digest, changes }: the Author's changes to the latest version, stored as the
 * next one (never approved). 201 with it; 200 when the same request key was already used. 409 PLAN_CHANGED, PLAN_STALE.
 */
export const changePlan = defineEndpoint({
  params: idParams('planId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    const outcome = await evaluation!.changeVerificationPlan(params.planId, await readBody(), session);
    return outcome.replayed ? reply({ plan: outcome.plan, replayed: true }) : reply({ plan: outcome.plan }, 201);
  }
});
