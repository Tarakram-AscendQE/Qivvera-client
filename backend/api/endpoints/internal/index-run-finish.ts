import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/applications/:applicationId/index-runs/:runId/finish — ends a running index run with its outcome. */
export const indexRunFinish = serviceEndpoint({
  params: idParams('applicationId', 'runId'),
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.finishIndexRun(params.applicationId, params.runId, body)
});
