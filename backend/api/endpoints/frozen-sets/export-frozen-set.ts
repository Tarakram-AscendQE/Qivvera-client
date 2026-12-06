import { errorBody } from '../../common/errors.js';
import { download, reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * GET /api/frozen-sets/:setId/export — the canonical body and its digest as a JSON file, for verification and the
 * steps after freezing. Refused (409) if the stored body no longer matches its digest. Any role on the application.
 */
export const exportFrozenSet = defineEndpoint({
  params: idParams('setId'),
  async handle({ services: { evaluation }, params, session, requestId }) {
    const set = await evaluation!.frozenSet(params.setId, session);
    if (!set.digestVerified) return reply(errorBody('FROZEN_SET_DIGEST_MISMATCH', 'The stored set no longer matches its digest. It cannot be exported.', requestId), 409);
    return download({ digest: set.digest, body: set.body }, `qivvera-frozen-set-${params.setId}.json`);
  }
});
