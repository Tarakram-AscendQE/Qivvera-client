-- Platform schema, version 1 of its own ledger (platform.platform_migrations).
-- The list of tenants. Each tenant's records live in its own schema, tenant_<slug>; nothing here refers
-- to a tenant table. Ids and timestamps are TEXT, as in the workspace schema.
-- The checks repeat the application's rules, so a hand-edited row still cannot name another schema.

CREATE TABLE IF NOT EXISTS platform.tenants (
  id                  TEXT PRIMARY KEY CHECK (id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  slug                TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z][a-z0-9_]{1,40}$' AND slug NOT IN ('public', 'platform')),
  schema_name         TEXT NOT NULL UNIQUE CHECK (schema_name = 'tenant_' || slug),
  display_name        TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 200),
  status              TEXT NOT NULL CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  provisioning        TEXT NOT NULL CHECK (provisioning IN ('PENDING', 'SCHEMA_READY', 'READY', 'FAILED')),
  provisioning_error  TEXT CHECK ((provisioning = 'FAILED') = (provisioning_error IS NOT NULL)),
  created_at          TEXT NOT NULL,
  created_by          TEXT NOT NULL CHECK (char_length(created_by) BETWEEN 1 AND 200)
);
