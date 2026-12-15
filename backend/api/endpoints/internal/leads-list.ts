import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/evaluations/:evaluationId/leads/list — the claims the lenses made but could not quote, in the order saved. */
export const leadsList = serviceEndpoint({
  params: idParams('evaluationId'),
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.leads(params.evaluationId, body)
});
