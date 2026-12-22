import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** GET /api/changes/:changeId/generations — the change's generations of obligations at its newest commit. Any role on the application. */
export const listGenerations = defineEndpoint({
  params: idParams('changeId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.listGenerations(params.changeId, session));
  }
});
