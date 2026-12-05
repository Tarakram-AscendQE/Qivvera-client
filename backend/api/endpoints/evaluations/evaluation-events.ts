import { InputError } from '../../common/errors.js';
import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/** GET /api/evaluations/:evaluationId/events?after=N — the progress timeline after event N (polled every 2 s). Any role. */
export const evaluationEvents = defineEndpoint({
  params: idParams('evaluationId'),
  query(search) {
    for (const key of search.keys()) if (key !== 'after') throw new InputError('UNSUPPORTED_QUERY', 'Only after is supported.');
    const raw = search.get('after') ?? '0';
    if (!/^\d{1,15}$/.test(raw)) throw new InputError('INVALID_FIELD', 'after: a non-negative event number.');
    return { after: Number(raw) };
  },
  async handle({ services: { evaluation }, params, query, session }) {
    return reply(await evaluation!.evaluationEvents(params.evaluationId, query.after, session));
  }
});
