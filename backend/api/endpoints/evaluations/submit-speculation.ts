import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/evaluations/:evaluationId/speculations/:speculationId/submit — { note } (10 to 2000 characters).
 * Author on the application, while the evaluation is in review and the idea is still proposed. One transaction creates the
 * obligation (origin SPECULATED, the Author as proposer, criticality MEDIUM, no fact), submits it to the Policy Authority,
 * marks the idea submitted, tells the Policy Authorities and writes the event. → 201 { obligationId, evaluationStatus }.
 */
export const submitSpeculation = defineEndpoint({
  params: idParams('evaluationId', 'speculationId'),
  async handle({ services: { evaluation, repository }, params, session, readBody }) {
    return reply(await evaluation!.submitSpeculation(params.evaluationId, params.speculationId, await readBody(), session, {
      addGeneratedObligations: repository.addGeneratedObligations.bind(repository),
      transitionObligationIn: repository.transitionObligationIn.bind(repository)
    }), 201);
  }
});
