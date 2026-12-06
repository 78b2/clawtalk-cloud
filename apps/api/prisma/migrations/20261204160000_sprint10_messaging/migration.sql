-- Sprint 10 omnichannel messaging (SMS and WhatsApp): conversations, messages, provider_events.
-- Tenant isolation: every table carries tenant_id, ENABLE + FORCE RLS, and one FOR ALL policy on app_current_tenant_id().
-- Composite foreign keys keep a message and its assignee inside the same tenant (a plain FK would ignore RLS).
-- Message bodies live only in messages.body. provider_events stores identifiers and kinds, never a body.
BEGIN;

CREATE TYPE "MessagingChannel" AS ENUM ('SMS', 'WHATSAPP');
CREATE TYPE "ConversationStatus" AS ENUM ('OPEN', 'CLOSED');
CREATE TYPE "MessageDirection" AS ENUM ('INBOUND', 'OUTBOUND');
CREATE TYPE "MessageStatus" AS ENUM ('RECEIVED', 'QUEUED', 'SENT', 'DELIVERED', 'FAILED');
CREATE TYPE "ProviderEventKind" AS ENUM ('INBOUND', 'STATUS');

-- One conversation per (tenant, channel, customer number). The number runs on business_number (a tenant DID).
CREATE TABLE "conversations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "channel" "MessagingChannel" NOT NULL,
    "contact_number" VARCHAR(32) NOT NULL,
    "business_number" VARCHAR(32) NOT NULL,
    "status" "ConversationStatus" NOT NULL DEFAULT 'OPEN',
    "assigned_user_id" UUID,
    "last_inbound_at" TIMESTAMPTZ,
    "last_message_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "conversations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "conversations_tenant_id_id_key" UNIQUE ("tenant_id", "id"),
    CONSTRAINT "conversations_tenant_id_channel_contact_number_key" UNIQUE ("tenant_id", "channel", "contact_number"),
    CONSTRAINT "conversations_contact_number_format" CHECK ("contact_number" ~ '^\+?[0-9]{4,15}$'),
    CONSTRAINT "conversations_business_number_format" CHECK ("business_number" ~ '^\+?[0-9]{4,15}$')
);

ALTER TABLE "conversations" ADD CONSTRAINT "conversations_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- Assignee in the same tenant. SET NULL names only the column, so tenant_id (NOT NULL) is never nulled.
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_tenant_id_assigned_user_id_fkey" FOREIGN KEY ("tenant_id", "assigned_user_id") REFERENCES "users"("tenant_id", "id") ON DELETE SET NULL ("assigned_user_id") ON UPDATE CASCADE;

CREATE INDEX "conversations_tenant_id_last_message_at_idx" ON "conversations"("tenant_id", "last_message_at" DESC);
CREATE INDEX "conversations_tenant_id_assigned_user_id_idx" ON "conversations"("tenant_id", "assigned_user_id");

-- Inbound and outbound messages. Body limit: 1600 characters (code points; VARCHAR counts characters).
CREATE TABLE "messages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "channel" "MessagingChannel" NOT NULL,
    "direction" "MessageDirection" NOT NULL,
    "status" "MessageStatus" NOT NULL,
    "body" VARCHAR(1600) NOT NULL,
    "template_id" VARCHAR(64),
    "template_params" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "provider_message_id" VARCHAR(128),
    "failure_code" VARCHAR(64),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "messages_channel_provider_message_id_key" UNIQUE ("channel", "provider_message_id"),
    CONSTRAINT "messages_body_length" CHECK (char_length("body") <= 1600),
    CONSTRAINT "messages_template_params_count" CHECK (coalesce(cardinality("template_params"), 0) <= 10),
    CONSTRAINT "messages_template_params_need_template" CHECK (coalesce(cardinality("template_params"), 0) = 0 OR "template_id" IS NOT NULL),
    CONSTRAINT "messages_template_outbound_whatsapp_only" CHECK ("template_id" IS NULL OR ("channel" = 'WHATSAPP' AND "direction" = 'OUTBOUND')),
    CONSTRAINT "messages_direction_status_match" CHECK (
        ("direction" = 'INBOUND' AND "status" = 'RECEIVED')
        OR ("direction" = 'OUTBOUND' AND "status" IN ('QUEUED', 'SENT', 'DELIVERED', 'FAILED'))
    ),
    CONSTRAINT "messages_failure_code_only_when_failed" CHECK ("failure_code" IS NULL OR "status" = 'FAILED')
);

ALTER TABLE "messages" ADD CONSTRAINT "messages_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- Same tenant as the conversation: the composite key is (tenant_id, id) on conversations.
ALTER TABLE "messages" ADD CONSTRAINT "messages_tenant_id_conversation_id_fkey" FOREIGN KEY ("tenant_id", "conversation_id") REFERENCES "conversations"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "messages_tenant_id_conversation_id_created_at_idx" ON "messages"("tenant_id", "conversation_id", "created_at");

-- Provider event ledger: the idempotency gate. A repeat (channel, event_id) is stored once.
CREATE TABLE "provider_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "channel" "MessagingChannel" NOT NULL,
    "event_id" VARCHAR(128) NOT NULL,
    "kind" "ProviderEventKind" NOT NULL,
    "received_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "provider_events_channel_event_id_key" UNIQUE ("channel", "event_id"),
    CONSTRAINT "provider_events_event_id_length" CHECK (char_length("event_id") >= 1)
);

ALTER TABLE "provider_events" ADD CONSTRAINT "provider_events_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "provider_events_tenant_id_idx" ON "provider_events"("tenant_id");

-- Row-level security on all three tables, enforced on the owner too.
ALTER TABLE "conversations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "conversations" FORCE ROW LEVEL SECURITY;
ALTER TABLE "messages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "messages" FORCE ROW LEVEL SECURITY;
ALTER TABLE "provider_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "provider_events" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON "conversations" FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON "messages" FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON "provider_events" FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

-- Runtime role: no DELETE on messages or provider events (history is kept), no UPDATE on provider events (append-only).
REVOKE ALL ON "conversations", "messages", "provider_events" FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON "conversations" TO azid_app;
GRANT SELECT, INSERT, UPDATE ON "messages" TO azid_app;
GRANT SELECT, INSERT ON "provider_events" TO azid_app;

COMMIT;
