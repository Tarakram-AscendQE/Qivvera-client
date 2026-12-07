import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /internal/evaluations/:evaluationId/evidence — saves a tool result an agent saw (up to 60,000 characters) and
 * answers its label (E1, E2 …); the same item again keeps its first label.
 */
export const evidenceAdd = serviceEndpoint({
  params: idParams('evaluationId'),
  maxBytes: 524288,
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.addEvidence(params.evaluationId, body)
});
