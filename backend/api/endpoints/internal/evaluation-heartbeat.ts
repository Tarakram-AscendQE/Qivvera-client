import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/evaluations/:evaluationId/heartbeat — a sign of life, with the tokens used so far. */
export const evaluationHeartbeat = serviceEndpoint({
  params: idParams('evaluationId'),
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.heartbeat(params.evaluationId, body)
});
