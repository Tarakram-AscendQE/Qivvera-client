import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/coverage-checks/:checkId/fail — ends a coverage check FAILED with a code and a sentence. Once per check. */
export const coverageFail = serviceEndpoint({
  params: idParams('checkId'),
  maxBytes: 262144,
  handle: ({ evaluation, params, body }) => evaluation.coverageResults.fail(params.checkId, body)
});
