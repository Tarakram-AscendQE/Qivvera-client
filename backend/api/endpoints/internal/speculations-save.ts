import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /internal/evaluations/:evaluationId/speculations — the agents' speculated ideas with the Critic's verdict on each: kept ideas
 * are stored PROPOSED, dropped ones DROPPED with who dropped them and why. Once per evaluation; saving sends nothing (publish does).
 */
export const speculationsSave = serviceEndpoint({
  params: idParams('evaluationId'),
  maxBytes: 1048576,
  status: 201,
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.saveSpeculations(params.evaluationId, body)
});
