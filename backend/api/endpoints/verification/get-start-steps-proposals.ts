import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * GET /api/frozen-sets/:setId/start-steps-proposals — the Execution Agent's newest proposal for the application's start steps, and what may be
 * asked now. Any role. Writes nothing and calls nobody.
 */
export const getStartStepsProposals = defineEndpoint({
  params: idParams('setId'),
  async handle({ services: { evaluation }, params, session }) {
    return reply(await evaluation!.startStepsProposals(params.setId, session));
  }
});
