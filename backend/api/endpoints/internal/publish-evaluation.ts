import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /internal/evaluations/:evaluationId/publish — the agents service's last step ({ tenant }): every proposed
 * candidate of the evaluation becomes a DRAFT obligation, and the evaluation awaits review. No session or Origin:
 * the service token only, compared in constant time. The route exists only when an agents service is configured
 * (fails closed), runs inside the served tenant, refuses another tenant's name, and publishes nothing twice.
 */
export const publishEvaluation = serviceEndpoint({
  params: idParams('evaluationId'),
  handle: ({ evaluation, services: { repository }, params, body }) =>
    evaluation.publish(params.evaluationId, body, repository.addGeneratedObligations.bind(repository))
});
