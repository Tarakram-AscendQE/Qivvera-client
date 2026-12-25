import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** A round of 500 policy obligations can hold 2500 links to decide, and as many added by hand. */
const BODY_LIMIT = 512 * 1024;

/**
 * POST /api/policy-mapping-rounds/:roundId/submit — { requestKey, proposalsDigest, decisions: [{ proposalId, action }],
 * added: [{ obligationId, policyLabel }] }: the Author's decision on every proposed link, all or nothing. Author on the
 * application. 200 with the round, PASSED or STOPPED (and `replayed: true` for the same request key again).
 * 404 ROUND_NOT_FOUND; 409 ROUND_CHANGED, ROUND_NOT_AWAITING_AUTHOR, SET_INTEGRITY_FAILED; 400 PROPOSAL_UNKNOWN,
 * DECISION_MISSING, DECISION_DUPLICATED, OBLIGATION_UNKNOWN, POLICY_LABEL_UNKNOWN, LINK_ALREADY_PROPOSED, LINK_DUPLICATED.
 */
export const submitVerificationRound = defineEndpoint({
  params: idParams('roundId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    const outcome = await evaluation!.submitVerificationRound(params.roundId, await readBody(BODY_LIMIT), session);
    return outcome.replayed ? reply({ round: outcome.round, replayed: true }) : reply({ round: outcome.round });
  }
});
