import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/evaluations/:evaluationId/events — appends one timeline event and answers its number. */
export const evaluationEvent = serviceEndpoint({
  params: idParams('evaluationId'),
  status: 201,
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.addEvent(params.evaluationId, body)
});
