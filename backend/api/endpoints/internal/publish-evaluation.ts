import { errorBody } from '../../common/errors.js';
import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /internal/evaluations/:evaluationId/publish — the agents service's last step ({ tenant }): every proposed
 * candidate of the evaluation becomes a DRAFT obligation, and the evaluation awaits review. No session or Origin:
 * the service token only, compared in constant time. The route exists only when an agents service is configured
 * (fails closed), runs inside the served tenant, refuses another tenant's name, and publishes nothing twice.
 */
export const publishEvaluation = defineEndpoint<{ evaluationId: string }, undefined, null>({
  params: idParams('evaluationId'),
  async handle({ services: { evaluation, repository }, params, req, readBody, requestId }) {
    if (!evaluation?.verifyServiceToken(req.headers.authorization)) return reply(errorBody('SERVICE_TOKEN_REQUIRED', 'A valid service token is required.', requestId), 401);
    return reply(await evaluation.publish(params.evaluationId, await readBody(), repository.addGeneratedObligations.bind(repository)));
  }
});
