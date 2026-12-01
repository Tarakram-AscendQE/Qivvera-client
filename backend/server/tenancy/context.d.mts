/** Types for context.mjs, used by the TypeScript API layer (backend/api). */
export interface TenantContext {
  readonly id: string;
  readonly slug: string;
  readonly schemaName: string;
}
export declare const PLATFORM_SCHEMA: 'platform';
export declare function checkSchemaName(name: unknown): string;
/** Runs `fn` with `tenant` as the current tenant, including everything `fn` awaits. */
export declare function withTenant<T>(tenant: TenantContext, fn: () => T): T;
export declare function currentTenant(): TenantContext;
export declare function optionalTenant(): TenantContext | undefined;
