import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /internal/evaluations/:evaluationId/query — runs one query an agent wrote (already checked by the agents
 * service) with the tenant's read-only login, scoped to the evaluation's application: at most 200 rows, as text.
 */
export const agentQuery = serviceEndpoint({
  params: idParams('evaluationId'),
  maxBytes: 65536,
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.query(params.evaluationId, body)
});
