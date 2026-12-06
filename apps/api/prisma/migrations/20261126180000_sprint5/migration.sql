-- Sprint 5: Inbound Call Routing, Ring Groups, Voicemails, and Call Recordings.

-- CreateEnum
CREATE TYPE "RingStrategy" AS ENUM ('RING_ALL', 'ROUND_ROBIN', 'LONGEST_IDLE');

-- CreateTable
CREATE TABLE "call_flows" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" VARCHAR(500),
    "published_version" INTEGER NOT NULL DEFAULT 1,
    "record_calls" BOOLEAN NOT NULL DEFAULT false,
    "flow_json" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "call_flows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "did_numbers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "tenant_slug" VARCHAR(20) NOT NULL,
    "number" VARCHAR(32) NOT NULL,
    "label" VARCHAR(120),
    "call_flow_id" UUID,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "did_numbers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ring_groups" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "strategy" "RingStrategy" NOT NULL DEFAULT 'RING_ALL',
    "ring_timeout_sec" INTEGER NOT NULL DEFAULT 25,
    "acw_seconds" INTEGER NOT NULL DEFAULT 15,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "ring_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ring_group_members" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "ring_group_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ring_group_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "voicemails" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "call_uuid" UUID,
    "did_number" VARCHAR(32) NOT NULL,
    "caller_number" VARCHAR(64) NOT NULL,
    "recipient_user_id" UUID,
    "s3_bucket" VARCHAR(120) NOT NULL,
    "s3_key" VARCHAR(300) NOT NULL,
    "duration_sec" INTEGER NOT NULL DEFAULT 0,
    "listened" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "voicemails_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "call_recordings" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "call_uuid" UUID NOT NULL,
    "caller_number" VARCHAR(64),
    "destination_number" VARCHAR(64),
    "s3_bucket" VARCHAR(120) NOT NULL,
    "s3_key" VARCHAR(300) NOT NULL,
    "size_bytes" INTEGER NOT NULL DEFAULT 0,
    "duration_sec" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "call_recordings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "call_flows_tenant_id_idx" ON "call_flows"("tenant_id");
CREATE UNIQUE INDEX "call_flows_tenant_id_id_key" ON "call_flows"("tenant_id", "id");

CREATE UNIQUE INDEX "did_numbers_number_key" ON "did_numbers"("number");
CREATE INDEX "did_numbers_tenant_id_idx" ON "did_numbers"("tenant_id");
CREATE UNIQUE INDEX "did_numbers_tenant_id_id_key" ON "did_numbers"("tenant_id", "id");

CREATE INDEX "ring_groups_tenant_id_idx" ON "ring_groups"("tenant_id");
CREATE UNIQUE INDEX "ring_groups_tenant_id_id_key" ON "ring_groups"("tenant_id", "id");

CREATE INDEX "ring_group_members_tenant_id_ring_group_id_idx" ON "ring_group_members"("tenant_id", "ring_group_id");
CREATE UNIQUE INDEX "ring_group_members_ring_group_id_user_id_key" ON "ring_group_members"("ring_group_id", "user_id");

CREATE INDEX "voicemails_tenant_id_created_at_idx" ON "voicemails"("tenant_id", "created_at" DESC);
CREATE INDEX "call_recordings_tenant_id_created_at_idx" ON "call_recordings"("tenant_id", "created_at" DESC);
CREATE INDEX "call_recordings_tenant_id_call_uuid_idx" ON "call_recordings"("tenant_id", "call_uuid");

-- AddForeignKey
ALTER TABLE "call_flows" ADD CONSTRAINT "call_flows_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "did_numbers" ADD CONSTRAINT "did_numbers_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "did_numbers" ADD CONSTRAINT "did_numbers_tenant_id_tenant_slug_fkey" FOREIGN KEY ("tenant_id", "tenant_slug") REFERENCES "tenants"("id", "slug") ON DELETE CASCADE ON UPDATE RESTRICT;
ALTER TABLE "did_numbers" ADD CONSTRAINT "did_numbers_tenant_id_call_flow_id_fkey" FOREIGN KEY ("tenant_id", "call_flow_id") REFERENCES "call_flows"("tenant_id", "id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ring_groups" ADD CONSTRAINT "ring_groups_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ring_group_members" ADD CONSTRAINT "ring_group_members_tenant_id_ring_group_id_fkey" FOREIGN KEY ("tenant_id", "ring_group_id") REFERENCES "ring_groups"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ring_group_members" ADD CONSTRAINT "ring_group_members_tenant_id_user_id_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "voicemails" ADD CONSTRAINT "voicemails_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "voicemails" ADD CONSTRAINT "voicemails_tenant_id_recipient_user_id_fkey" FOREIGN KEY ("tenant_id", "recipient_user_id") REFERENCES "users"("tenant_id", "id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "call_recordings" ADD CONSTRAINT "call_recordings_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
