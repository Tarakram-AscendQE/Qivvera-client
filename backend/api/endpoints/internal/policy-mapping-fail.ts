import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /internal/policy-mapping-rounds/:roundId/fail — ends a verification round FAILED with a code and a sentence (for
 * unreadable policy files, the files, from which the server writes the sentence). Once per round.
 */
export const policyMappingFail = serviceEndpoint({
  params: idParams('roundId'),
  maxBytes: 262144,
  handle: ({ evaluation, params, body }) => evaluation.policyMappingResults.fail(params.roundId, body)
});
