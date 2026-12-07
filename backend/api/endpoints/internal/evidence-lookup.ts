import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/evaluations/:evaluationId/evidence/lookup — the evaluation's evidence with the given labels, exact text included. */
export const evidenceLookup = serviceEndpoint({
  params: idParams('evaluationId'),
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.evidence(params.evaluationId, body)
});
