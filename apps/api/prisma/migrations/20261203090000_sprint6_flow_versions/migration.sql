-- Sprint 6 (task 6.7): every saved version of a call flow, so a bad edit can be rolled back. Tenant isolation as in
-- Sprint 5 (FORCE RLS, composite FK to the parent flow in the same tenant).
CREATE TABLE "call_flow_versions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "call_flow_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "flow_json" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "call_flow_versions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "call_flow_versions_version_pos" CHECK ("version" >= 1)
);

CREATE UNIQUE INDEX "call_flow_versions_flow_version_key" ON "call_flow_versions"("call_flow_id", "version");
CREATE INDEX "call_flow_versions_tenant_id_idx" ON "call_flow_versions"("tenant_id");

ALTER TABLE "call_flow_versions" ADD CONSTRAINT "call_flow_versions_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "call_flow_versions" ADD CONSTRAINT "call_flow_versions_tenant_id_call_flow_id_fkey"
  FOREIGN KEY ("tenant_id", "call_flow_id") REFERENCES "call_flows"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE call_flow_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE call_flow_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON call_flow_versions FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

REVOKE ALL ON call_flow_versions FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON call_flow_versions TO azid_app;
