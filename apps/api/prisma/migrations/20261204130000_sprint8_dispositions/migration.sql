-- Sprint 8 (tasks 8.6-8.8): one disposition per dialed call, callbacks, and the tenant time zone used to read callback
-- times. Every table carries tenant_id with ENABLE + FORCE RLS (ADR-0003). Composite foreign keys keep a row on its
-- parent's tenant. The record is append-only for the runtime role: no UPDATE or DELETE grant.
BEGIN;

-- The tenant's IANA zone. A callback time is a wall-clock time in this zone; the API validates the name (Intl), SQL
-- only keeps it short and non-blank.
ALTER TABLE "tenants" ADD COLUMN "timezone" VARCHAR(64) NOT NULL DEFAULT 'UTC';
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_timezone_nonblank" CHECK (char_length(btrim("timezone")) >= 1);

-- CreateEnum: the closed disposition list (task 8.6).
CREATE TYPE "DispositionCode" AS ENUM ('SALE', 'INTERESTED', 'CALLBACK', 'NOT_INTERESTED', 'DNC', 'NO_ANSWER');

-- CreateTable
CREATE TABLE "call_dispositions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "call_uuid" UUID NOT NULL,
    "campaign_id" UUID NOT NULL,
    "contact_id" UUID NOT NULL,
    "agent_user_id" UUID,
    "disposition" "DispositionCode" NOT NULL,
    "callback_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "call_dispositions_pkey" PRIMARY KEY ("id"),
    -- A callback has a time, and only a callback has one.
    CONSTRAINT "call_dispositions_callback_time_iff_callback" CHECK (("disposition" = 'CALLBACK') = ("callback_at" IS NOT NULL))
);

-- CreateIndex: one disposition per call, per tenant (a replayed POST gets 409, not a second row).
CREATE UNIQUE INDEX "call_dispositions_tenant_id_call_uuid_key" ON "call_dispositions"("tenant_id", "call_uuid");
CREATE INDEX "call_dispositions_tenant_id_campaign_id_idx" ON "call_dispositions"("tenant_id", "campaign_id");
CREATE INDEX "call_dispositions_tenant_id_campaign_id_contact_id_idx" ON "call_dispositions"("tenant_id", "campaign_id", "contact_id");

-- AddForeignKey
ALTER TABLE "call_dispositions" ADD CONSTRAINT "call_dispositions_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- A campaign with recorded outcomes is not hard-deleted: the history and the callbacks it holds stay.
ALTER TABLE "call_dispositions" ADD CONSTRAINT "call_dispositions_tenant_id_campaign_id_fkey" FOREIGN KEY ("tenant_id", "campaign_id") REFERENCES "campaigns"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- The agent may be removed later; the outcome of the call is kept (SET NULL on the user column only).
ALTER TABLE "call_dispositions" ADD CONSTRAINT "call_dispositions_tenant_id_agent_user_id_fkey" FOREIGN KEY ("tenant_id", "agent_user_id") REFERENCES "users"("tenant_id", "id") ON DELETE SET NULL ("agent_user_id") ON UPDATE CASCADE;

-- Row-level security, enforced on the owner too (ADR-0003).
ALTER TABLE "call_dispositions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "call_dispositions" FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "call_dispositions" FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

-- Grants: insert and read only. A disposition is a record of what happened on a call and cannot be edited or erased.
REVOKE ALL ON "call_dispositions" FROM PUBLIC;
GRANT SELECT, INSERT ON "call_dispositions" TO azid_app;

COMMIT;
