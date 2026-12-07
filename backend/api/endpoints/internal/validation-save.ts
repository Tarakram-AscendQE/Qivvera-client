import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/evaluations/:evaluationId/validation — the validate step's flags and drops, in one transaction. */
export const validationSave = serviceEndpoint({
  params: idParams('evaluationId'),
  maxBytes: 1048576,
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.saveValidation(params.evaluationId, body)
});
