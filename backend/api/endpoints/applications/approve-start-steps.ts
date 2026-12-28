import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** The largest steps that the rules allow, with room for how JSON writes them. */
const MAX_BYTES = 262144;

/**
 * POST /api/applications/:applicationId/start-steps — { requestKey, after, steps }: approves these steps as the next version. Author. `after` is
 * the version the page showed. 201 with the steps; 200 when the same request was already stored. 400 START_STEPS_INVALID, START_STEPS_SECRET;
 * 409 START_STEPS_CHANGED, REQUEST_KEY_REUSED, APPLICATION_ARCHIVED.
 */
export const approveStartSteps = defineEndpoint({
  params: idParams('applicationId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    const { replayed, ...shown } = await evaluation!.approveStartSteps(params.applicationId, await readBody(MAX_BYTES), session);
    return replayed ? reply({ ...shown, replayed: true }) : reply(shown, 201);
  }
});
