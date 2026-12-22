import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** GET /api/changes/:changeId/versions — the change's versions of obligations at its newest commit. Any role on the application. */
export const listVersions = defineEndpoint({
  params: idParams('changeId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.listVersions(params.changeId, session));
  }
});
