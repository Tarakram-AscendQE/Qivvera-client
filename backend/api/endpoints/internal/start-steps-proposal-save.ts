import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /internal/start-steps-proposals/:proposalId/save — the start steps the Execution Agent proposes, or why a run could not start, from the agents
 * service. Node checks the steps with the rules of an approval. Once per proposal.
 */
export const startStepsProposalSave = serviceEndpoint({
  params: idParams('proposalId'),
  maxBytes: 524288,
  handle: ({ evaluation, params, body }) => evaluation.startStepsProposalResults.save(params.proposalId, body)
});
