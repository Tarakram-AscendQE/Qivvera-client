-- REVIEW TEMPLATE ONLY. Apply once per database as the authorized owner, after `npm run migrate` has created
-- the platform schema. Replace qivvera_web and qivvera_worker with the actual non-owner runtime roles; this
-- creates no account. Both runtimes read the tenant list: the web server at startup, the worker every round.
-- Neither may change it. The registry also confirms the platform schema version (platform_migrations).
REVOKE ALL ON platform.tenants, platform.platform_migrations FROM qivvera_web, qivvera_worker;
GRANT USAGE ON SCHEMA platform TO qivvera_web, qivvera_worker;
GRANT SELECT ON platform.tenants, platform.platform_migrations TO qivvera_web, qivvera_worker;
