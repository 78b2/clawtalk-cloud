-- Sprint 8: power dialer campaigns (8.1), contact lists (8.2), Do-Not-Call (8.9) and an audit trail of uploads and DNC
-- changes. Every table carries tenant_id with ENABLE + FORCE RLS (ADR-0003). Composite foreign keys keep a child on its
-- parent's tenant: foreign-key checks ignore RLS, so a plain tenant-blind FK would let tenant A point at B's DID.
BEGIN;

-- CreateEnum
CREATE TYPE "CampaignStatus" AS ENUM ('DRAFT', 'RUNNING', 'PAUSED', 'DONE');
CREATE TYPE "CampaignContactStatus" AS ENUM ('PENDING', 'SUPPRESSED_DNC');

-- CreateTable
CREATE TABLE "campaigns" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "status" "CampaignStatus" NOT NULL DEFAULT 'DRAFT',
    "caller_did_id" UUID,
    "ring_group_id" UUID,
    "voicemail_audio" VARCHAR(240) NOT NULL,
    "pause_seconds" INTEGER NOT NULL DEFAULT 5,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "campaigns_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "campaigns_name_nonblank" CHECK (char_length(btrim("name")) >= 1),
    CONSTRAINT "campaigns_pause_range" CHECK ("pause_seconds" >= 3 AND "pause_seconds" <= 30),
    -- Second line of defence for the closed audio alphabet (the API checks the exact grammar in flow-validation.ts).
    CONSTRAINT "campaigns_voicemail_alphabet" CHECK ("voicemail_audio" ~ '^(tone_stream://[%(),.;=0-9a-zA-Z_-]{1,200}|local_stream://moh)$')
);

-- CreateTable
CREATE TABLE "campaign_contacts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "campaign_id" UUID NOT NULL,
    "phone" VARCHAR(16) NOT NULL,
    "first_name" VARCHAR(64),
    "last_name" VARCHAR(64),
    "custom_fields" JSONB NOT NULL DEFAULT '{}',
    "status" "CampaignContactStatus" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_contacts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "campaign_contacts_phone_e164" CHECK ("phone" ~ '^\+[1-9][0-9]{7,14}$'),
    CONSTRAINT "campaign_contacts_custom_object" CHECK (jsonb_typeof("custom_fields") = 'object')
);

-- CreateTable
CREATE TABLE "dnc_numbers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "phone" VARCHAR(16) NOT NULL,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dnc_numbers_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "dnc_numbers_phone_e164" CHECK ("phone" ~ '^\+[1-9][0-9]{7,14}$')
);

-- CreateTable
CREATE TABLE "campaign_dnc" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "campaign_id" UUID NOT NULL,
    "phone" VARCHAR(16) NOT NULL,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_dnc_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "campaign_dnc_phone_e164" CHECK ("phone" ~ '^\+[1-9][0-9]{7,14}$')
);

-- CreateTable: insert-only. Counts only, never phone numbers or names (no UPDATE or DELETE grant below).
CREATE TABLE "audit_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "actor_user_id" UUID,
    "action" VARCHAR(48) NOT NULL,
    "entity_type" VARCHAR(32) NOT NULL,
    "entity_id" UUID,
    "counts" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "audit_events_action_format" CHECK ("action" ~ '^[A-Z_]{1,48}$'),
    CONSTRAINT "audit_events_counts_object" CHECK (jsonb_typeof("counts") = 'object')
);

-- CreateIndex
CREATE INDEX "campaigns_tenant_id_idx" ON "campaigns"("tenant_id");
CREATE UNIQUE INDEX "campaigns_tenant_id_id_key" ON "campaigns"("tenant_id", "id");

CREATE UNIQUE INDEX "campaign_contacts_campaign_id_phone_key" ON "campaign_contacts"("campaign_id", "phone");
CREATE INDEX "campaign_contacts_tenant_id_idx" ON "campaign_contacts"("tenant_id");
CREATE INDEX "campaign_contacts_tenant_id_campaign_id_status_idx" ON "campaign_contacts"("tenant_id", "campaign_id", "status");
CREATE INDEX "campaign_contacts_tenant_id_phone_idx" ON "campaign_contacts"("tenant_id", "phone");

CREATE UNIQUE INDEX "dnc_numbers_tenant_id_phone_key" ON "dnc_numbers"("tenant_id", "phone");
CREATE INDEX "dnc_numbers_tenant_id_idx" ON "dnc_numbers"("tenant_id");

CREATE UNIQUE INDEX "campaign_dnc_campaign_id_phone_key" ON "campaign_dnc"("campaign_id", "phone");
CREATE INDEX "campaign_dnc_tenant_id_idx" ON "campaign_dnc"("tenant_id");

CREATE INDEX "audit_events_tenant_id_created_at_idx" ON "audit_events"("tenant_id", "created_at" DESC);

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- A DID or ring group that is removed leaves the campaign without that target; the dialer refuses to run such a campaign.
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_tenant_id_caller_did_id_fkey" FOREIGN KEY ("tenant_id", "caller_did_id") REFERENCES "did_numbers"("tenant_id", "id") ON DELETE SET NULL ("caller_did_id") ON UPDATE CASCADE;
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_tenant_id_ring_group_id_fkey" FOREIGN KEY ("tenant_id", "ring_group_id") REFERENCES "ring_groups"("tenant_id", "id") ON DELETE SET NULL ("ring_group_id") ON UPDATE CASCADE;

ALTER TABLE "campaign_contacts" ADD CONSTRAINT "campaign_contacts_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "campaign_contacts" ADD CONSTRAINT "campaign_contacts_tenant_id_campaign_id_fkey" FOREIGN KEY ("tenant_id", "campaign_id") REFERENCES "campaigns"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "dnc_numbers" ADD CONSTRAINT "dnc_numbers_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "campaign_dnc" ADD CONSTRAINT "campaign_dnc_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "campaign_dnc" ADD CONSTRAINT "campaign_dnc_tenant_id_campaign_id_fkey" FOREIGN KEY ("tenant_id", "campaign_id") REFERENCES "campaigns"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-level security on every Sprint 8 tenant table, enforced on the owner too (ADR-0003).
ALTER TABLE "campaigns"         ENABLE ROW LEVEL SECURITY;
ALTER TABLE "campaigns"         FORCE  ROW LEVEL SECURITY;
ALTER TABLE "campaign_contacts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "campaign_contacts" FORCE  ROW LEVEL SECURITY;
ALTER TABLE "dnc_numbers"       ENABLE ROW LEVEL SECURITY;
ALTER TABLE "dnc_numbers"       FORCE  ROW LEVEL SECURITY;
ALTER TABLE "campaign_dnc"      ENABLE ROW LEVEL SECURITY;
ALTER TABLE "campaign_dnc"      FORCE  ROW LEVEL SECURITY;
ALTER TABLE "audit_events"      ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_events"      FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "campaigns" FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON "campaign_contacts" FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON "dnc_numbers" FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON "campaign_dnc" FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON "audit_events" FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

-- Grants: the runtime role reads and writes the campaign tables; audit_events is insert-only for it.
REVOKE ALL ON "campaigns", "campaign_contacts", "dnc_numbers", "campaign_dnc", "audit_events" FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON "campaigns", "campaign_contacts", "dnc_numbers", "campaign_dnc" TO azid_app;
GRANT SELECT, INSERT ON "audit_events" TO azid_app;

COMMIT;
