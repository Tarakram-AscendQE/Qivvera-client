import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/plans/:planId/approve — { digest }: the Author approves the exact plan the page showed. Both repositories' latest
 * commits are read from GitHub first. 200. 409 PLAN_CHANGED, PLAN_STALE, PLAN_BLOCKED; a GitHub failure approves nothing.
 */
export const approveVerificationPlan = defineEndpoint({
  params: idParams('planId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    const outcome = await evaluation!.approveVerificationPlan(params.planId, await readBody(), session);
    return reply({ plan: outcome.plan, replayed: outcome.replayed });
  }
});
