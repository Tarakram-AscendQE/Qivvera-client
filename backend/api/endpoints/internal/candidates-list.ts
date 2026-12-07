import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/evaluations/:evaluationId/candidates/list — the evaluation's proposed candidates, in the order they were saved. */
export const candidatesList = serviceEndpoint({
  params: idParams('evaluationId'),
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.candidates(params.evaluationId, body)
});
