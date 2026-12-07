import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/applications/:applicationId/index-runs — starts one source's index run (409 INDEX_BUSY while another pass indexes it). */
export const indexRunStart = serviceEndpoint({
  params: idParams('applicationId'),
  status: 201,
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.startIndexRun(params.applicationId, body)
});
