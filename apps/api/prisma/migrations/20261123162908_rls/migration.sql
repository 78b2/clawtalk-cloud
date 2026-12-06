-- Tenant isolation (spec 19 §5.3, ADR-0003). Hand-written: Prisma cannot express RLS, CHECKs or grants.
-- Runs as azid_owner (DATABASE_MIGRATE_URL). Every mistake fails closed:
--   * context unset/empty -> app_current_tenant_id() is NULL -> no row matches, INSERT fails WITH CHECK (42501)
--   * FORCE applies the policies to the table owner too
--   * azid_app gets explicit grants only; there are no default privileges, so a new table is invisible to it
--     until a migration grants access (enforced by rls-coverage.int.test.ts).

-- Fail-closed accessor: unset (NULL) or reverted-to-'' both become NULL. A non-UUID value raises a cast error.
CREATE FUNCTION app_current_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid $$;

-- Domain constraints.
ALTER TABLE tenants        ADD CONSTRAINT tenants_slug_format   CHECK (slug ~ '^[a-z0-9]{3,20}$');
ALTER TABLE users          ADD CONSTRAINT users_email_lower     CHECK (email = lower(email));
ALTER TABLE sip_extensions ADD CONSTRAINT sip_ext_number_format CHECK (extension_number ~ '^[0-9]{3,6}$');

-- Row-level security, enforced for the owner as well.
ALTER TABLE tenants        ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants        FORCE  ROW LEVEL SECURITY;
ALTER TABLE users          ENABLE ROW LEVEL SECURITY;
ALTER TABLE users          FORCE  ROW LEVEL SECURITY;
ALTER TABLE sip_extensions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sip_extensions FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON tenants FOR ALL
  USING (id = app_current_tenant_id()) WITH CHECK (id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON users FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON sip_extensions FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

-- Privileges for the runtime role. _prisma_migrations already exists here, so this also strips PUBLIC from it.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO azid_app;
GRANT SELECT ON tenants TO azid_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON users, sip_extensions TO azid_app;
GRANT EXECUTE ON FUNCTION app_current_tenant_id() TO azid_app;
-- No ALTER DEFAULT PRIVILEGES: new tables need explicit grants.
