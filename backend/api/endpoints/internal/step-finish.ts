import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/evaluations/:evaluationId/steps/finish — ends a running attempt with its output (up to 256 KB). */
export const stepFinish = serviceEndpoint({
  params: idParams('evaluationId'),
  maxBytes: 262144,
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.finishStep(params.evaluationId, body)
});
