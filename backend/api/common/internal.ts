import type { z } from 'zod';
import { errorBody } from './errors.js';
import { reply, type Reply } from './respond.js';
import { defineEndpoint, type Endpoint } from './routing.js';
import type { EvaluationService, Services } from './services.js';

/** What an internal route's handler receives once the service token has been checked. */
export interface ServiceCall<Params> {
  readonly evaluation: EvaluationService;
  readonly services: Services;
  readonly params: Params;
  readonly body: unknown;
}

/**
 * An internal route that the agents service calls (routes.ts `internalRoutes`; P-32: every PostgreSQL read and write
 * of the agents goes through these). No session or Origin. First, before the body is read: an agents service is
 * configured and the request carries its token, compared in constant time; otherwise 401. Then the body is read with
 * this route's own size cap. The served tenant, the record lookups and the input rules are the service's job
 * (backend/server/evaluation/agents-store.mjs), which refuses a body naming another tenant before any query.
 */
export function serviceEndpoint<Params>(route: {
  readonly params: z.ZodType<Params>;
  /** The largest JSON body this route accepts (default 16 KB). */
  readonly maxBytes?: number;
  /** The success status (default 200). */
  readonly status?: number;
  handle(call: ServiceCall<Params>): Promise<unknown>;
}): Endpoint<Params, undefined, null> {
  return defineEndpoint<Params, undefined, null>({
    params: route.params,
    async handle({ services, params, req, readBody, requestId }): Promise<Reply> {
      const { evaluation } = services;
      if (!evaluation?.verifyServiceToken(req.headers.authorization))
        return reply(errorBody('SERVICE_TOKEN_REQUIRED', 'A valid service token is required.', requestId), 401);
      const body = await readBody(route.maxBytes);
      return reply(await route.handle({ evaluation, services, params, body }), route.status ?? 200);
    }
  });
}
