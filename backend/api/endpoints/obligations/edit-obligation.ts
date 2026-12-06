import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';
import { refuseEvaluationObligation } from '../../common/evaluation-guard.js';

/** PATCH /api/obligations/:obligationId — edits a requirement's text or source (version-checked). */
export const editObligation = defineEndpoint({
  params: idParams('obligationId'),
  async handle({ services, params, session, readBody }) {
    await refuseEvaluationObligation(services, params.obligationId);
    return reply(await services.repository.editObligation(params.obligationId, await readBody(), session));
  }
});
