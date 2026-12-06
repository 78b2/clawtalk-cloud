-- Sprint 9 number provisioning: an insert-only audit of DID assignment changes (ASSIGN on order, RELEASE on release).
-- Tenant table: ENABLE + FORCE RLS on app_current_tenant_id() (ADR-0003). The app role has SELECT and INSERT only, so the
-- audit cannot be edited or deleted through the application. Preview tokens are NOT stored here: they live in Redis,
-- hashed (src/modules/numbers/confirmation-tokens.ts).
BEGIN;

CREATE TABLE "number_assignment_audit" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "action" VARCHAR(16) NOT NULL,
    "number" VARCHAR(32) NOT NULL,
    "actor_user_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT "number_assignment_audit_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "number_assignment_audit_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "number_assignment_audit_action_check" CHECK ("action" IN ('ASSIGN', 'RELEASE')),
    CONSTRAINT "number_assignment_audit_number_format" CHECK ("number" ~ '^\+?[0-9]{4,15}$')
);

CREATE INDEX "number_assignment_audit_tenant_id_created_at_idx" ON "number_assignment_audit"("tenant_id", "created_at" DESC);

ALTER TABLE number_assignment_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE number_assignment_audit FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON number_assignment_audit FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

REVOKE ALL ON number_assignment_audit FROM PUBLIC;
GRANT SELECT, INSERT ON number_assignment_audit TO azid_app;

COMMIT;
