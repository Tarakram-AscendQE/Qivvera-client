import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/evaluations/:evaluationId/speculations/:speculationId/dismiss — { reason } (10 to 2000 characters).
 * Author on the application, while the evaluation is in review and the idea is still proposed. Records who and why;
 * creates no obligation and sends no notice. → { ok: true }.
 */
export const dismissSpeculation = defineEndpoint({
  params: idParams('evaluationId', 'speculationId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    return reply(await evaluation!.dismissSpeculation(params.evaluationId, params.speculationId, await readBody(), session));
  }
});
