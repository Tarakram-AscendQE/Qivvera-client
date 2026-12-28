import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/test-conflicts/:conflictId/answer — { answer, checks, reason, after }: an Author says which of a test and its obligation to
 * follow. `after` is how many answers the page showed. A plan that is not approved yet gets its next version, and a result that the answer
 * changes is stored again as the next one. 200 with the question; `replayed` when it was already this answer; `notice` when the pull
 * request could not be told of the new result. 409 CONFLICT_ANSWERED.
 */
export const answerConflict = defineEndpoint({
  params: idParams('conflictId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    return reply(await evaluation!.answerTestConflict(params.conflictId, await readBody(), session));
  }
});
