import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/evaluations/:evaluationId/submit-for-review — { expected: [{ id, version }] }, the drafts the page showed.
 * Author on the application, while the evaluation is in review. Every draft (the agents' and the hand-made) is submitted in
 * one all-or-nothing transaction and the Policy Authorities are told once. 409 OBLIGATIONS_CHANGED when the drafts are not
 * exactly the ones shown, 409 NOTHING_TO_SUBMIT when none is left. → 200 { submitted, evaluationStatus }.
 */
export const submitEvaluationObligations = defineEndpoint({
  params: idParams('evaluationId'),
  async handle({ services: { evaluation, repository }, params, session, readBody }) {
    return reply(await evaluation!.reviewSubmitAll(params.evaluationId, await readBody(), session, repository.transitionObligationIn.bind(repository)));
  }
});
