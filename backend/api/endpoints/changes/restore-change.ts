import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/changes/:changeId/restore — brings a deleted change back. Authors and Policy Authorities only;
 * recorded as one activity entry with an optional reason.
 */
export const restoreChange = defineEndpoint({
  params: idParams('changeId'),
  async handle({ services: { repository }, params, session, readBody }) {
    return reply(await repository.restoreChange(params.changeId, await readBody(), session));
  }
});
