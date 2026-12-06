-- Sprint 11 (tasks 11.1-11.3) and the task 6.8 webhook allow-list. Rules only: closed lists are CHECK constraints, so a
-- row the rules engine cannot evaluate cannot be written, even by a direct INSERT. Every table carries tenant_id and is
-- protected by FORCE RLS on app_current_tenant_id() (vault 06, section 3.2); grants to azid_app are explicit.

-- The tenant's webhook host allow-list. Empty by default: every webhook is refused until an Admin adds a host.
CREATE TABLE "webhook_allowed_hosts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "host" VARCHAR(253) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "webhook_allowed_hosts_pkey" PRIMARY KEY ("id"),
    -- A DNS name with a dot and an alphabetic top label: no IP text, no wildcard, no port, no path.
    CONSTRAINT "webhook_allowed_hosts_host_format" CHECK (
        "host" ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'
    )
);

CREATE UNIQUE INDEX "webhook_allowed_hosts_tenant_host_key" ON "webhook_allowed_hosts"("tenant_id", "host");

ALTER TABLE "webhook_allowed_hosts" ADD CONSTRAINT "webhook_allowed_hosts_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Automation rules: one trigger, one condition, one action, all from closed lists.
CREATE TABLE "automation_rules" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "trigger" VARCHAR(32) NOT NULL,
    "condition_type" VARCHAR(32) NOT NULL,
    "condition_disposition" "CdrDisposition",
    "condition_seconds" INTEGER,
    "action_type" VARCHAR(32) NOT NULL,
    "action_url" VARCHAR(2048),
    "action_title" VARCHAR(120),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "automation_rules_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "automation_rules_trigger_check" CHECK ("trigger" IN ('call.hungup', 'voicemail.received', 'campaign.disposition')),
    CONSTRAINT "automation_rules_condition_check" CHECK (
        ("condition_type" = 'disposition_equals' AND "condition_disposition" IS NOT NULL AND "condition_seconds" IS NULL)
     OR ("condition_type" = 'duration_over' AND "condition_seconds" BETWEEN 0 AND 86400 AND "condition_disposition" IS NULL)
    ),
    -- A voicemail has no disposition, so a disposition rule on it could never match.
    CONSTRAINT "automation_rules_disposition_trigger_check" CHECK (
        NOT ("trigger" = 'voicemail.received' AND "condition_type" = 'disposition_equals')
    ),
    CONSTRAINT "automation_rules_action_check" CHECK (
        ("action_type" = 'send_webhook' AND "action_url" IS NOT NULL AND "action_title" IS NULL)
     OR ("action_type" = 'create_task' AND "action_title" IS NOT NULL AND "action_url" IS NULL)
    )
);

CREATE UNIQUE INDEX "automation_rules_tenant_id_id_key" ON "automation_rules"("tenant_id", "id");
CREATE INDEX "automation_rules_tenant_id_trigger_idx" ON "automation_rules"("tenant_id", "trigger");

ALTER TABLE "automation_rules" ADD CONSTRAINT "automation_rules_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One row per (rule, event). The unique key is the idempotency guard: a replayed hangup cannot fire a rule twice.
CREATE TABLE "automation_runs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "rule_id" UUID NOT NULL,
    "event_key" VARCHAR(120) NOT NULL,
    "outcome" VARCHAR(16) NOT NULL,
    "reason" VARCHAR(32),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ,
    CONSTRAINT "automation_runs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "automation_runs_outcome_check" CHECK ("outcome" IN ('CLAIMED', 'SUCCESS', 'ERROR', 'TIMEOUT'))
);

CREATE UNIQUE INDEX "automation_runs_dedupe_key" ON "automation_runs"("tenant_id", "rule_id", "event_key");

ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- Composite FK: the rule must belong to the same tenant (FK checks ignore RLS, so a plain rule_id FK would not).
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_tenant_id_rule_id_fkey"
  FOREIGN KEY ("tenant_id", "rule_id") REFERENCES "automation_rules"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Tasks written by a create_task action. No FK to the rule: a task is a history row and outlives its rule.
CREATE TABLE "automation_tasks" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "rule_id" UUID NOT NULL,
    "call_uuid" UUID,
    "title" VARCHAR(120) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "automation_tasks_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "automation_tasks_tenant_id_created_at_idx" ON "automation_tasks"("tenant_id", "created_at" DESC);

ALTER TABLE "automation_tasks" ADD CONSTRAINT "automation_tasks_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- FORCE RLS on every tenant table, one policy that applies to everyone and checks both USING and WITH CHECK.
ALTER TABLE "webhook_allowed_hosts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "webhook_allowed_hosts" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "webhook_allowed_hosts" FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE "automation_rules" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "automation_rules" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "automation_rules" FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE "automation_runs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "automation_runs" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "automation_runs" FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE "automation_tasks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "automation_tasks" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "automation_tasks" FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

-- Explicit grants to the runtime role only (there are no default privileges). Tasks are append-only.
REVOKE ALL ON "webhook_allowed_hosts" FROM PUBLIC;
REVOKE ALL ON "automation_rules" FROM PUBLIC;
REVOKE ALL ON "automation_runs" FROM PUBLIC;
REVOKE ALL ON "automation_tasks" FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON "webhook_allowed_hosts" TO azid_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "automation_rules" TO azid_app;
GRANT SELECT, INSERT, UPDATE ON "automation_runs" TO azid_app;
GRANT SELECT, INSERT ON "automation_tasks" TO azid_app;
