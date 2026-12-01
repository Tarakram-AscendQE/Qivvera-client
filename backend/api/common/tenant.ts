import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { withTenant } from '../../../backend/server/tenancy/context.mjs';
import { refuse } from './errors.js';
import type { ServedTenant, TenantGate } from './services.js';

/**
 * Runs the rest of the request inside the served tenant's context, so every database call it makes uses that
 * tenant's schema. The tenant comes from the server's configuration (QIVVERA_TENANT), never from the request.
 *
 * First the gate checks the tenant's schema. While it is out of date, every request gets
 * 503 TENANT_SCHEMA_OUT_OF_DATE; the tenant is checked again on the next request, so it comes back as soon as it
 * has been migrated. The log names the tenant once per outage, never request data.
 */
export function tenantScope(tenant: ServedTenant, gate: TenantGate): RequestHandler {
  let outage = false;
  return (_req: Request, res: Response, next: NextFunction) => withTenant(tenant, async () => {
    try {
      await gate.check(tenant);
      outage = false;
    } catch (error) {
      if ((error as Error)?.message !== 'TENANT_SCHEMA_OUT_OF_DATE') return next(error);
      if (!outage) console.error(JSON.stringify({ event: 'tenant_schema_out_of_date', tenant: tenant.slug }));
      outage = true;
      return refuse(res, 503, 'TENANT_SCHEMA_OUT_OF_DATE', 'This workspace is being updated. Try again in a few minutes.');
    }
    next();
  });
}
