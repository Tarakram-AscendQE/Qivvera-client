import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** GET /api/frozen-sets/:setId/verification — every verification round of the set, with what each holds. Any role on the application. */
export const getVerification = defineEndpoint({
  params: idParams('setId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.verification(params.setId, session));
  }
});
