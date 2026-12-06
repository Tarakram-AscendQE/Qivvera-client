import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** GET /api/frozen-sets/:setId — a frozen obligation set, with its digest checked again. Any role on the application. */
export const getFrozenSet = defineEndpoint({
  params: idParams('setId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.frozenSet(params.setId, session));
  }
});
