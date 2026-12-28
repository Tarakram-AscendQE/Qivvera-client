import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /internal/start-steps-proposals/:proposalId/fail — ends a proposal FAILED with a code and a sentence. Once per proposal.
 */
export const startStepsProposalFail = serviceEndpoint({
  params: idParams('proposalId'),
  maxBytes: 524288,
  handle: ({ evaluation, params, body }) => evaluation.startStepsProposalResults.fail(params.proposalId, body)
});
