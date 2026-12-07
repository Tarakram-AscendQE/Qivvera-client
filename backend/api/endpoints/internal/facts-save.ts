import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/evaluations/:evaluationId/facts — one lens's checked facts and the ones it dropped (each quote found exactly in this evaluation's evidence). */
export const factsSave = serviceEndpoint({
  params: idParams('evaluationId'),
  maxBytes: 2097152,
  status: 201,
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.saveFacts(params.evaluationId, body)
});
