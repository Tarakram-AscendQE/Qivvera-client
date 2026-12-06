import { InputError } from './errors.js';
import type { Services } from './services.js';

/**
 * Obligations created by a PR evaluation are reviewed on that evaluation's review page, where application roles are
 * checked and a frozen set stays frozen. Today's obligation routes therefore refuse them (409); every other obligation
 * behaves exactly as before. No effect when the obligation workflow is off.
 */
export async function refuseEvaluationObligation(services: Services, obligationId: string): Promise<void> {
  const evaluationId = await services.evaluation?.owningEvaluation(obligationId);
  if (evaluationId) throw new InputError('OBLIGATION_IN_EVALUATION',
    `This obligation belongs to a PR evaluation. Review it on the evaluation's review page: #/evaluations/${evaluationId}/review`, 409);
}
