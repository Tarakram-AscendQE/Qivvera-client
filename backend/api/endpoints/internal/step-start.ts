import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/evaluations/:evaluationId/steps — records a step's next attempt (at most 3) and answers its number. */
export const stepStart = serviceEndpoint({
  params: idParams('evaluationId'),
  status: 201,
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.startStep(params.evaluationId, body)
});
