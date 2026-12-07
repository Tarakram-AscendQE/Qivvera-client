import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/applications/:applicationId/rag/rows — saves up to 20 RAG rows with their embeddings (up to 4 MB). */
export const ragRowsSave = serviceEndpoint({
  params: idParams('applicationId'),
  maxBytes: 4194304,
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.saveRagRows(params.applicationId, body)
});
