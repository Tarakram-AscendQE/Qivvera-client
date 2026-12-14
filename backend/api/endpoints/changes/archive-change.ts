import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/changes/:changeId/archive — "Delete change": hides the change from lists and counts and refuses every
 * write to it. Nothing is erased; restore undoes it. Refused while an evaluation or check of it is running.
 * Authors and Policy Authorities only; recorded as one activity entry with an optional reason.
 */
export const archiveChange = defineEndpoint({
  params: idParams('changeId'),
  async handle({ services: { repository }, params, session, readBody }) {
    return reply(await repository.archiveChange(params.changeId, await readBody(), session));
  }
});
