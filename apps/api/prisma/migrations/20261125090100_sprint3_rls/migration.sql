-- Sprint 3 tenant isolation, L-a and the pre-auth lookup (spec 21 §4, D15; ADR-0003 amendment).
-- Hand-written: Prisma cannot express RLS, CHECKs, grants or SECURITY DEFINER functions.
-- Runs as azid_owner (DATABASE_MIGRATE_URL) in ONE transaction: the NO FORCE / FORCE bracket below must never
-- be observable from outside (ALTER TABLE takes ACCESS EXCLUSIVE, so other sessions wait, then see FORCE).
-- Rule (repo-tested): every NO FORCE ROW LEVEL SECURITY in a migration has a matching FORCE in the same file.
BEGIN;

-- The role is cluster-wide and created outside migrations (01-roles.sh on a fresh volume, `pnpm db:roles` on an
-- existing one). Fail loudly instead of half-applying.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'azid_lookup')
    THEN RAISE EXCEPTION 'role azid_lookup missing: run pnpm db:roles (runbook)'; END IF;
END $$;

-- ---------------------------------------------------------------------------------------------------------
-- L-a: sip_user = <slug>-<ext>, declaratively. A CHECK cannot read `tenants`, so the slug is copied into
-- sip_extensions.tenant_slug and pinned by the FK (tenant_id, tenant_slug) -> tenants(id, slug) ON UPDATE
-- RESTRICT from the sprint3 migration (FK checks ignore RLS). The backfill needs to see every row, so FORCE is
-- lifted for the owner for the UPDATE only. azid_app never had BYPASS, and plain ENABLE RLS still applies to it.
-- An existing row whose sip_user is not <slug>-<ext> makes this migration fail (fail closed, fix the data).
-- ---------------------------------------------------------------------------------------------------------
ALTER TABLE tenants        NO FORCE ROW LEVEL SECURITY;
ALTER TABLE sip_extensions NO FORCE ROW LEVEL SECURITY;
UPDATE sip_extensions e SET tenant_slug = t.slug FROM tenants t WHERE t.id = e.tenant_id;
ALTER TABLE tenants        FORCE ROW LEVEL SECURITY;
ALTER TABLE sip_extensions FORCE ROW LEVEL SECURITY;

ALTER TABLE sip_extensions ALTER COLUMN tenant_slug SET NOT NULL;
ALTER TABLE sip_extensions ADD CONSTRAINT sip_user_is_slug_ext CHECK (sip_user = tenant_slug || '-' || extension_number);

-- ---------------------------------------------------------------------------------------------------------
-- Domain constraints for the new tables.
-- ---------------------------------------------------------------------------------------------------------
ALTER TABLE refresh_tokens ADD CONSTRAINT refresh_tokens_hash_len   CHECK (octet_length(token_hash) = 32);
ALTER TABLE cdrs           ADD CONSTRAINT cdrs_sip_user_format      CHECK (sip_user ~ '^[a-z0-9]{3,20}-[0-9]{3,6}$');
ALTER TABLE cdrs           ADD CONSTRAINT cdrs_billsec_nonneg       CHECK (billsec >= 0);
ALTER TABLE cdrs           ADD CONSTRAINT cdrs_ended_after_start    CHECK (ended_at >= started_at);
ALTER TABLE cdrs           ADD CONSTRAINT cdrs_answered_after_start CHECK (answered_at IS NULL OR answered_at >= started_at);

-- ---------------------------------------------------------------------------------------------------------
-- Row-level security on the new tenant tables, enforced for the owner as well.
-- ---------------------------------------------------------------------------------------------------------
ALTER TABLE auth_sessions  ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_sessions  FORCE  ROW LEVEL SECURITY;
ALTER TABLE refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE refresh_tokens FORCE  ROW LEVEL SECURITY;
ALTER TABLE cdrs           ENABLE ROW LEVEL SECURITY;
ALTER TABLE cdrs           FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON auth_sessions FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON refresh_tokens FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON cdrs FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

-- Explicit grants only (there are no default privileges).
REVOKE ALL ON auth_sessions, refresh_tokens, cdrs FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON auth_sessions, refresh_tokens TO azid_app;  -- no DELETE (purge job, Sprint 12, as owner)
GRANT SELECT, INSERT ON cdrs TO azid_app;                                    -- CDRs are immutable

-- ---------------------------------------------------------------------------------------------------------
-- Pre-auth lookup (D15). azid_lookup (NOLOGIN, no BYPASSRLS) owns two SECURITY DEFINER functions and reads
-- through SELECT-only `lookup_read` policies plus column grants. azid_app gets EXECUTE only, so the whole
-- pre-auth read path is these two functions. The rls-coverage test allows exactly these two non-tenant policies.
-- ---------------------------------------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO azid_lookup;
GRANT SELECT (id, tenant_id, email, password_hash, role, status) ON users TO azid_lookup;
GRANT SELECT (id, slug, status) ON tenants TO azid_lookup;
CREATE POLICY lookup_read ON users   FOR SELECT TO azid_lookup USING (true);
CREATE POLICY lookup_read ON tenants FOR SELECT TO azid_lookup USING (true);

CREATE FUNCTION auth_login_lookup(p_email text)
  RETURNS TABLE (user_id uuid, tenant_id uuid, tenant_slug text, password_hash text, role text, user_status text, tenant_status text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT u.id, u.tenant_id, t.slug::text, u.password_hash::text, u.role::text, u.status::text, t.status::text
    FROM public.users u JOIN public.tenants t ON t.id = u.tenant_id
   WHERE u.email = lower(btrim(p_email)) LIMIT 1 $$;

CREATE FUNCTION tenant_id_by_slug(p_slug text) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT id FROM public.tenants WHERE slug = p_slug $$;

-- ACL first: after the ownership change azid_owner (member WITH INHERIT FALSE) can no longer GRANT/REVOKE on
-- these functions. ALTER OWNER carries the ACL over to the new owner.
REVOKE ALL ON FUNCTION auth_login_lookup(text), tenant_id_by_slug(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_login_lookup(text), tenant_id_by_slug(text) TO azid_app;

-- ALTER ... OWNER TO needs the new owner to have CREATE on the schema (and azid_owner to be able to SET ROLE
-- azid_lookup, granted WITH SET TRUE by the roles script). CREATE is granted for these two statements only.
GRANT CREATE ON SCHEMA public TO azid_lookup;
ALTER FUNCTION auth_login_lookup(text) OWNER TO azid_lookup;
ALTER FUNCTION tenant_id_by_slug(text) OWNER TO azid_lookup;
REVOKE CREATE ON SCHEMA public FROM azid_lookup;

COMMIT;
