import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';
import { idParams } from '../../common/validate.js';

/**
 * POST /api/applications/:applicationId/embedding-consent — the EMBEDDING consent for an application registered without it
 * ({ confirm: true }), from the Edit application page. 201 with { created: true, embeddingConsent } when recorded; 200 with
 * { created: false, embeddingConsent } when one already stands. 400 unless confirm is exactly true, 403 unless an Author on the
 * application, 404 for an unknown application (or another tenant's), 409 APPLICATION_ARCHIVED.
 */
export const giveEmbeddingConsent = defineEndpoint({
  params: idParams('applicationId'),
  async handle({ services: { evaluation }, params, session, readBody }) {
    const answer = await evaluation!.giveEmbeddingConsent(params.applicationId, await readBody(), session);
    return reply(answer, answer.created ? 201 : 200);
  }
});
