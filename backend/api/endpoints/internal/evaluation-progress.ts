import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/evaluations/:evaluationId/progress — the evaluation's status and the outputs of its DONE steps ({ tenant }). */
export const evaluationProgress = serviceEndpoint({
  params: idParams('evaluationId'),
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.progress(params.evaluationId, body)
});
