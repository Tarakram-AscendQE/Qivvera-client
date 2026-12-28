import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/conflict-checks/:checkId/fail — ends a comparison FAILED with a code and a sentence. Once per comparison. */
export const conflictCheckFail = serviceEndpoint({
  params: idParams('checkId'),
  maxBytes: 262144,
  handle: ({ evaluation, params, body }) => evaluation.conflictCheckResults.fail(params.checkId, body)
});
