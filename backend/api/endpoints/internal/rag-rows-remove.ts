import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/applications/:applicationId/rag/remove — removes RAG rows no longer in their source, by key. */
export const ragRowsRemove = serviceEndpoint({
  params: idParams('applicationId'),
  maxBytes: 262144,
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.removeRagRows(params.applicationId, body)
});
