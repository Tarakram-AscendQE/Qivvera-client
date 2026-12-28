import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** GET /api/verification-results/:resultId — one stored verification result. Any role. */
export const getResult = defineEndpoint({
  params: idParams('resultId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.verificationResult(params.resultId, session));
  }
});
