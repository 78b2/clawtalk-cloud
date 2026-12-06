-- Public contact / quote requests from the marketing site. Not tenant data: there is no tenant before a sale, so the
-- table has no tenant_id. Row-level security is still forced: the app role may only INSERT, and the owner reads.
CREATE TABLE "contact_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(120) NOT NULL,
    "company" VARCHAR(160) NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "phone" VARCHAR(32),
    "message" TEXT NOT NULL,
    "source_ip_hash" VARCHAR(64),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "contact_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "contact_requests_message_len" CHECK (char_length("message") BETWEEN 10 AND 4000),
    CONSTRAINT "contact_requests_email_len" CHECK (char_length("email") BETWEEN 3 AND 254)
);

ALTER TABLE "contact_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "contact_requests" FORCE ROW LEVEL SECURITY;

CREATE POLICY "contact_requests_insert_app" ON "contact_requests" FOR INSERT TO azid_app WITH CHECK (true);
CREATE POLICY "contact_requests_read_owner" ON "contact_requests" FOR SELECT TO azid_owner USING (true);

GRANT INSERT ON "contact_requests" TO azid_app;
