import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/applications/:applicationId/index-cursors/read — where a source was last read. */
export const indexCursorRead = serviceEndpoint({
  params: idParams('applicationId'),
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.indexCursor(params.applicationId, body)
});
