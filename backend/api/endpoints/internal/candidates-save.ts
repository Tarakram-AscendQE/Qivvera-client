import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/evaluations/:evaluationId/candidates — the writer's candidates (each citing this evaluation's facts) and those not kept. */
export const candidatesSave = serviceEndpoint({
  params: idParams('evaluationId'),
  maxBytes: 2097152,
  status: 201,
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.saveCandidates(params.evaluationId, body)
});
