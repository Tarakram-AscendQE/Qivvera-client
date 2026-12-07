import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/applications/:applicationId/index-cursors — saves where a source was read up to. */
export const indexCursorSave = serviceEndpoint({
  params: idParams('applicationId'),
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.saveIndexCursor(params.applicationId, body)
});
