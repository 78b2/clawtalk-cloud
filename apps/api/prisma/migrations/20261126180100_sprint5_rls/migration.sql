-- Sprint 5 tenant isolation (FORCE RLS), domain CHECKs, grants, and column-scoped DID lookup (ADR-0003).
BEGIN;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'azid_lookup')
    THEN RAISE EXCEPTION 'role azid_lookup missing: run pnpm db:roles (runbook)'; END IF;
END $$;

-- Domain CHECK constraints.
ALTER TABLE call_flows         ADD CONSTRAINT call_flows_version_pos         CHECK (published_version >= 1);
ALTER TABLE did_numbers        ADD CONSTRAINT did_numbers_number_format      CHECK (number ~ '^\+?[0-9]{4,15}$');
ALTER TABLE ring_groups        ADD CONSTRAINT ring_groups_timeout_range      CHECK (ring_timeout_sec >= 5 AND ring_timeout_sec <= 300);
ALTER TABLE ring_groups        ADD CONSTRAINT ring_groups_acw_range          CHECK (acw_seconds >= 0 AND acw_seconds <= 600);
ALTER TABLE voicemails         ADD CONSTRAINT voicemails_duration_nonneg     CHECK (duration_sec >= 0);
ALTER TABLE call_recordings    ADD CONSTRAINT call_recordings_nonneg         CHECK (size_bytes >= 0 AND duration_sec >= 0);

-- Row-level security on all Sprint 5 tenant tables, enforced on owner too.
ALTER TABLE call_flows         ENABLE ROW LEVEL SECURITY;
ALTER TABLE call_flows         FORCE  ROW LEVEL SECURITY;
ALTER TABLE did_numbers        ENABLE ROW LEVEL SECURITY;
ALTER TABLE did_numbers        FORCE  ROW LEVEL SECURITY;
ALTER TABLE ring_groups        ENABLE ROW LEVEL SECURITY;
ALTER TABLE ring_groups        FORCE  ROW LEVEL SECURITY;
ALTER TABLE ring_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE ring_group_members FORCE  ROW LEVEL SECURITY;
ALTER TABLE voicemails         ENABLE ROW LEVEL SECURITY;
ALTER TABLE voicemails         FORCE  ROW LEVEL SECURITY;
ALTER TABLE call_recordings    ENABLE ROW LEVEL SECURITY;
ALTER TABLE call_recordings    FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON call_flows FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON did_numbers FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON ring_groups FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON ring_group_members FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON voicemails FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON call_recordings FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

REVOKE ALL ON call_flows, did_numbers, ring_groups, ring_group_members, voicemails, call_recordings FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON call_flows, did_numbers, ring_groups, ring_group_members, voicemails, call_recordings TO azid_app;

-- Pre-tenant inbound DID lookup for Outbound ESL (:8040): column-scoped azid_lookup SELECT only.
GRANT SELECT (id, tenant_id, tenant_slug, number, call_flow_id, enabled) ON did_numbers TO azid_lookup;
CREATE POLICY lookup_read ON did_numbers FOR SELECT TO azid_lookup USING (true);

CREATE FUNCTION did_lookup_by_number(p_number text)
  RETURNS TABLE (did_id uuid, tenant_id uuid, tenant_slug text, call_flow_id uuid, enabled boolean, tenant_status text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT d.id, d.tenant_id, d.tenant_slug::text, d.call_flow_id, d.enabled, t.status::text
    FROM public.did_numbers d JOIN public.tenants t ON t.id = d.tenant_id
   WHERE d.number = btrim(p_number) LIMIT 1 $$;

REVOKE ALL ON FUNCTION did_lookup_by_number(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION did_lookup_by_number(text) TO azid_app;

GRANT CREATE ON SCHEMA public TO azid_lookup;
ALTER FUNCTION did_lookup_by_number(text) OWNER TO azid_lookup;
REVOKE CREATE ON SCHEMA public FROM azid_lookup;

COMMIT;
