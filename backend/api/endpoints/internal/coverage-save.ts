import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /internal/coverage-checks/:checkId/save — one coverage check's statuses and matches, from the agents service. Node
 * checks every rule it can again and refuses the whole save on any break. Once per check.
 */
export const coverageSave = serviceEndpoint({
  params: idParams('checkId'),
  maxBytes: 8388608,
  handle: ({ evaluation, params, body }) => evaluation.coverageResults.save(params.checkId, body)
});
