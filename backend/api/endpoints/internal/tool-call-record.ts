import { serviceEndpoint } from '../../common/internal.js';
import { idParams } from '../../common/validate.js';

/** POST /internal/evaluations/:evaluationId/tool-calls — records one agent tool call (also a heartbeat while the run works). */
export const toolCallRecord = serviceEndpoint({
  params: idParams('evaluationId'),
  maxBytes: 131072,
  status: 201,
  handle: ({ evaluation, params, body }) => evaluation.agentsStore.recordToolCall(params.evaluationId, body)
});
