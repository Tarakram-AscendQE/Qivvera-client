import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/changes/:changeId/evaluations — evaluates one pull request at the exact head the page showed
 * ({ pullNumber, expectedHeadSha, aiConfirmed: true, requestKey }). 201 with the evaluation; 200 when the same request
 * key was already used. Author on the change's application.
 */
export const startEvaluation = defineEndpoint({
  params: idParams('changeId'),
  async handle({ services: { evaluation, repository }, params, session, readBody }) {
    const outcome = await evaluation!.evaluate(params.changeId, await readBody(), session, repository.createRevision.bind(repository));
    // Start the agents (spec §3) when the deployment has them. Best effort: the evaluation is saved either way, and
    // its page shows the run's steps, or that it is still queued.
    if (!outcome.replayed && evaluation!.agentsConfigured)
      void evaluation!.requestRun(outcome.evaluationId, session).catch(() => console.error('RUN_REQUEST_AFTER_EVALUATE_FAILED'));
    const view = await evaluation!.getEvaluation(outcome.evaluationId, session);
    return outcome.replayed ? reply({ ...(view as object), replayed: true }) : reply(view, 201);
  }
});
