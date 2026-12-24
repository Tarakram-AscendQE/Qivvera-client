import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /internal/policy-mapping-rounds/:roundId/save — a verification round's pinned list, checked proposals and suggestions.
 * Node checks every rule again and refuses the whole save on any break; then the round waits for its Author. Once per round.
 * Up to 500 pinned policy obligations of 4000 characters each, their links and copy-ready suggestions: hence the large limit.
 */
export const policyMappingSave = serviceEndpoint({
  params: idParams('roundId'),
  maxBytes: 8388608,
  handle: ({ evaluation, params, body }) => evaluation.policyMappingResults.save(params.roundId, body)
});
