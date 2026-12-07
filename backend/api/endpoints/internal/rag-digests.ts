import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/applications/:applicationId/rag/digests — each row's key and content digest in one RAG collection. */
export const ragDigests = serviceEndpoint({
  params: idParams('applicationId'),
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.ragDigests(params.applicationId, body)
});
