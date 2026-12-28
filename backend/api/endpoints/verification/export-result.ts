import { download } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** GET /api/verification-results/:resultId/export — the exact stored record and its digest as a JSON file. Refused (409) when they no longer match. Any role. */
export const exportResult = defineEndpoint({
  params: idParams('resultId'),
  async handle({ services: { evaluation }, params, session }) {
    const { id, digest, body } = await evaluation!.verificationResultRecord(params.resultId, session);
    return download({ digest, body }, `qivvera-verification-result-${id}.json`);
  }
});
