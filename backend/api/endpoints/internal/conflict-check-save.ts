import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /internal/conflict-checks/:checkId/save — what the analyst said of one failed test and its obligation, from the agents service: a
 * disagreement with both texts, or null. Node checks the obligation's text again. Once per comparison.
 */
export const conflictCheckSave = serviceEndpoint({
  params: idParams('checkId'),
  maxBytes: 262144,
  handle: ({ evaluation, params, body }) => evaluation.conflictCheckResults.save(params.checkId, body)
});
