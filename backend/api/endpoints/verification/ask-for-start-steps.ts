import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/frozen-sets/:setId/start-steps-proposals — { requestKey, afterRunId, aiConfirmed }: an Author asks the Execution Agent for start
 * steps, or with `afterRunId` why that run could not start. Only with the AI confirmation. 202 with the proposal; 200 when the same request
 * key was already used. 409 PROPOSAL_RUNNING, RUN_NOT_ASKABLE, RUN_ALREADY_EXPLAINED, OPENROUTER_NOT_CONFIGURED, REPOSITORY_NOT_CONFIGURED;
 * 503 AGENTS_NOT_CONFIGURED.
 */
export const askForStartSteps = defineEndpoint({
  params: idParams('setId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    const outcome = await evaluation!.askForStartSteps(params.setId, await readBody(), session);
    return reply(outcome, outcome.replayed ? 200 : 202);
  }
});
