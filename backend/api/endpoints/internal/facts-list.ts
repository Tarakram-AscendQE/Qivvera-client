import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/evaluations/:evaluationId/facts/list — the evaluation's facts, in the order they were saved. */
export const factsList = serviceEndpoint({
  params: idParams('evaluationId'),
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.facts(params.evaluationId, body)
});
