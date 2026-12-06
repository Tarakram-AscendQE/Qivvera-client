import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/evaluations/:evaluationId/freeze — { rationale, expected: [{ id, version }] }: freezes the decided set the
 * page showed. Policy Authority on the application. 201 with the frozen set; 409 SET_NOT_DECIDED or SET_CHANGED.
 */
export const freezeEvaluation = defineEndpoint({
  params: idParams('evaluationId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    return reply(await evaluation!.freeze(params.evaluationId, await readBody(), session), 201);
  }
});
