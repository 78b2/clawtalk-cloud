-- Sprint 9 billing engine (vault 31; supersedes the single-balance wallet sketched in vault 15).
-- Money is integer minor units (BIGINT). Per-minute rates are integer millicents per minute (1 minor unit = 1000 millicents).
-- Every table carries tenant_id with ENABLE + FORCE RLS and one FOR ALL policy (ADR-0003). Grants are explicit.
-- Invariants that Prisma cannot express live here: CHECKs, immutable rows (trigger, also for the owner), and journals that
-- must balance at COMMIT (deferred constraint trigger). The `cdrs` table is read only; nothing here changes it.
BEGIN;

-- 1. Rate plan: one per tenant. Currency, billing increment (1, 6 or 60 s) and the optional spend cap in minor units.
CREATE TABLE rate_plans (
  id               UUID         NOT NULL DEFAULT gen_random_uuid(),
  tenant_id        UUID         NOT NULL,
  name             VARCHAR(120) NOT NULL,
  currency         CHAR(3)      NOT NULL,
  increment_sec    INTEGER      NOT NULL,
  spend_cap_minor  BIGINT,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT rate_plans_pkey PRIMARY KEY (id),
  CONSTRAINT rate_plans_tenant_id_key UNIQUE (tenant_id),
  CONSTRAINT rate_plans_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT rate_plans_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT rate_plans_increment_values CHECK (increment_sec IN (1, 6, 60)),
  CONSTRAINT rate_plans_cap_nonneg CHECK (spend_cap_minor IS NULL OR spend_cap_minor >= 0)
);

-- 2. Rate rows: longest-prefix price per direction, in force from effective_from (UTC date). Immutable: a correction is a new row.
CREATE TABLE rate_rows (
  id                       UUID        NOT NULL DEFAULT gen_random_uuid(),
  tenant_id                UUID        NOT NULL,
  plan_id                  UUID        NOT NULL,
  direction                VARCHAR(16) NOT NULL,
  prefix                   VARCHAR(20) NOT NULL,
  rate_millicents_per_min  INTEGER     NOT NULL,
  effective_from           DATE        NOT NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT rate_rows_pkey PRIMARY KEY (id),
  CONSTRAINT rate_rows_plan_id_direction_prefix_effective_from_key UNIQUE (plan_id, direction, prefix, effective_from),
  CONSTRAINT rate_rows_tenant_id_plan_id_fkey FOREIGN KEY (tenant_id, plan_id) REFERENCES rate_plans (tenant_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT rate_rows_direction_values CHECK (direction IN ('INBOUND', 'OUTBOUND')),
  CONSTRAINT rate_rows_prefix_format CHECK (prefix ~ '^[0-9]{1,20}$'),
  CONSTRAINT rate_rows_rate_nonneg CHECK (rate_millicents_per_min >= 0)
);
CREATE INDEX rate_rows_tenant_id_direction_idx ON rate_rows (tenant_id, direction);

-- 3. Usage lines: exactly one per CDR (cdr_id UNIQUE is the rating idempotency key). Immutable.
--    amount_minor is checked against the rounding rule: ceil(billed_sec * rate_millicents / 60000).
CREATE TABLE usage_lines (
  id                      UUID        NOT NULL DEFAULT gen_random_uuid(),
  tenant_id               UUID        NOT NULL,
  cdr_id                  UUID        NOT NULL,
  direction               VARCHAR(16),
  rating_status           VARCHAR(16) NOT NULL,
  currency                CHAR(3)     NOT NULL,
  increment_sec           INTEGER     NOT NULL,
  billsec                 INTEGER     NOT NULL,
  billed_sec              INTEGER     NOT NULL,
  rate_millicents_per_min INTEGER,
  rated_number            VARCHAR(64),
  amount_minor            BIGINT      NOT NULL,
  started_at              TIMESTAMPTZ NOT NULL,
  rated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT usage_lines_pkey PRIMARY KEY (id),
  CONSTRAINT usage_lines_cdr_id_key UNIQUE (cdr_id),
  CONSTRAINT usage_lines_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT usage_lines_direction_values CHECK (direction IS NULL OR direction IN ('INBOUND', 'OUTBOUND')),
  CONSTRAINT usage_lines_status_values CHECK (rating_status IN ('RATED', 'NO_RATE', 'NOT_BILLABLE')),
  CONSTRAINT usage_lines_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT usage_lines_increment_values CHECK (increment_sec IN (1, 6, 60)),
  CONSTRAINT usage_lines_billsec_nonneg CHECK (billsec >= 0),
  CONSTRAINT usage_lines_billed_rounded CHECK (
    (rating_status = 'NOT_BILLABLE' AND billed_sec = 0)
    OR (rating_status <> 'NOT_BILLABLE' AND billed_sec >= billsec AND billed_sec % increment_sec = 0)
  ),
  CONSTRAINT usage_lines_rate_nonneg CHECK (rate_millicents_per_min IS NULL OR rate_millicents_per_min >= 0),
  CONSTRAINT usage_lines_rated_has_rate CHECK (rating_status <> 'RATED' OR rate_millicents_per_min IS NOT NULL),
  CONSTRAINT usage_lines_amount_is_charge CHECK (
    amount_minor >= 0
    AND (rating_status = 'RATED' OR amount_minor = 0)
    AND amount_minor = CEIL((billed_sec::numeric * COALESCE(rate_millicents_per_min, 0)) / 60000)::BIGINT
  )
);
CREATE INDEX usage_lines_tenant_id_started_at_idx ON usage_lines (tenant_id, started_at);

-- 4. Ledger entries: double entry. A journal is the set of entries sharing journal_id (a usage line id, or a payment).
--    Accounts: RECEIVABLE (what the tenant owes), REVENUE, CASH (collected). Entries are immutable.
CREATE TABLE ledger_entries (
  id             UUID        NOT NULL DEFAULT gen_random_uuid(),
  tenant_id      UUID        NOT NULL,
  journal_id     UUID        NOT NULL,
  account        VARCHAR(16) NOT NULL,
  side           VARCHAR(6)  NOT NULL,
  amount_minor   BIGINT      NOT NULL,
  currency       CHAR(3)     NOT NULL,
  source         VARCHAR(16) NOT NULL,
  usage_line_id  UUID,
  payment_ref    VARCHAR(120),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ledger_entries_pkey PRIMARY KEY (id),
  -- A provider reference is booked once per account (a replayed payment cannot credit twice). NULLs do not collide.
  CONSTRAINT ledger_entries_tenant_id_account_payment_ref_key UNIQUE (tenant_id, account, payment_ref),
  CONSTRAINT ledger_entries_tenant_id_usage_line_id_fkey FOREIGN KEY (tenant_id, usage_line_id) REFERENCES usage_lines (tenant_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT ledger_entries_account_values CHECK (account IN ('RECEIVABLE', 'REVENUE', 'CASH')),
  CONSTRAINT ledger_entries_side_values CHECK (side IN ('DEBIT', 'CREDIT')),
  CONSTRAINT ledger_entries_amount_positive CHECK (amount_minor > 0),
  CONSTRAINT ledger_entries_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT ledger_entries_source_values CHECK (source IN ('USAGE', 'PAYMENT'))
);
CREATE INDEX ledger_entries_tenant_id_journal_id_idx ON ledger_entries (tenant_id, journal_id);

-- A journal must net to zero. Checked at COMMIT, so a journal written in several statements is judged whole.
CREATE FUNCTION ledger_assert_journal_balanced() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  v_net BIGINT;
BEGIN
  SELECT COALESCE(SUM(CASE WHEN side = 'DEBIT' THEN amount_minor ELSE -amount_minor END), 0)
    INTO v_net
    FROM ledger_entries
   WHERE journal_id = NEW.journal_id;
  IF v_net <> 0 THEN
    RAISE EXCEPTION 'ledger journal % does not balance (net % minor units)', NEW.journal_id, v_net
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER ledger_entries_journal_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_assert_journal_balanced();

-- 5. Invoices: numbered per tenant (seq is 1, 2, 3 ... within a tenant). Issued at creation, never changed.
CREATE TABLE invoices (
  id            UUID        NOT NULL DEFAULT gen_random_uuid(),
  tenant_id     UUID        NOT NULL,
  seq           INTEGER     NOT NULL,
  number        VARCHAR(32) NOT NULL,
  currency      CHAR(3)     NOT NULL,
  period_start  DATE        NOT NULL,
  period_end    DATE        NOT NULL,
  total_minor   BIGINT      NOT NULL,
  line_count    INTEGER     NOT NULL,
  issued_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT invoices_pkey PRIMARY KEY (id),
  CONSTRAINT invoices_tenant_id_seq_key UNIQUE (tenant_id, seq),
  CONSTRAINT invoices_tenant_id_number_key UNIQUE (tenant_id, number),
  CONSTRAINT invoices_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT invoices_seq_positive CHECK (seq >= 1),
  CONSTRAINT invoices_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT invoices_period_order CHECK (period_end >= period_start),
  CONSTRAINT invoices_total_nonneg CHECK (total_minor >= 0),
  CONSTRAINT invoices_line_count_nonneg CHECK (line_count >= 0)
);

-- 6. Invoice lines: each usage line is invoiced at most once (usage_line_id UNIQUE). Immutable.
CREATE TABLE invoice_lines (
  id             UUID        NOT NULL DEFAULT gen_random_uuid(),
  tenant_id      UUID        NOT NULL,
  invoice_id     UUID        NOT NULL,
  usage_line_id  UUID        NOT NULL,
  direction      VARCHAR(16),
  billed_sec     INTEGER     NOT NULL,
  started_at     TIMESTAMPTZ NOT NULL,
  amount_minor   BIGINT      NOT NULL,
  CONSTRAINT invoice_lines_pkey PRIMARY KEY (id),
  CONSTRAINT invoice_lines_usage_line_id_key UNIQUE (usage_line_id),
  CONSTRAINT invoice_lines_tenant_id_invoice_id_fkey FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices (tenant_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT invoice_lines_tenant_id_usage_line_id_fkey FOREIGN KEY (tenant_id, usage_line_id) REFERENCES usage_lines (tenant_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT invoice_lines_amount_positive CHECK (amount_minor > 0),
  CONSTRAINT invoice_lines_direction_values CHECK (direction IS NULL OR direction IN ('INBOUND', 'OUTBOUND')),
  CONSTRAINT invoice_lines_billed_nonneg CHECK (billed_sec >= 0)
);
CREATE INDEX invoice_lines_tenant_id_invoice_id_idx ON invoice_lines (tenant_id, invoice_id);

-- Immutability: usage lines, ledger entries, invoices, invoice lines and rate rows reject UPDATE and DELETE, for every role.
-- (TRUNCATE is not blocked: it is the owner's reset tool in tests and is not a row mutation.)
CREATE FUNCTION billing_records_immutable() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed: billing records are immutable', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END $$;

CREATE TRIGGER usage_lines_immutable BEFORE UPDATE OR DELETE ON usage_lines
  FOR EACH ROW EXECUTE FUNCTION billing_records_immutable();
CREATE TRIGGER ledger_entries_immutable BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION billing_records_immutable();
CREATE TRIGGER invoices_immutable BEFORE UPDATE OR DELETE ON invoices
  FOR EACH ROW EXECUTE FUNCTION billing_records_immutable();
CREATE TRIGGER invoice_lines_immutable BEFORE UPDATE OR DELETE ON invoice_lines
  FOR EACH ROW EXECUTE FUNCTION billing_records_immutable();
CREATE TRIGGER rate_rows_immutable BEFORE UPDATE OR DELETE ON rate_rows
  FOR EACH ROW EXECUTE FUNCTION billing_records_immutable();

-- Row-level security: FORCE applies to the owner too (ADR-0003).
ALTER TABLE rate_plans     ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_plans     FORCE  ROW LEVEL SECURITY;
ALTER TABLE rate_rows      ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_rows      FORCE  ROW LEVEL SECURITY;
ALTER TABLE usage_lines    ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_lines    FORCE  ROW LEVEL SECURITY;
ALTER TABLE ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_entries FORCE  ROW LEVEL SECURITY;
ALTER TABLE invoices       ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices       FORCE  ROW LEVEL SECURITY;
ALTER TABLE invoice_lines  ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_lines  FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON rate_plans FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON rate_rows FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON usage_lines FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON ledger_entries FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON invoices FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY tenant_isolation ON invoice_lines FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

-- Grants (no default privileges: explicit, per table). Append-only for the app role; the spend cap is the only
-- column of rate_plans the app may change.
REVOKE ALL ON rate_plans, rate_rows, usage_lines, ledger_entries, invoices, invoice_lines FROM PUBLIC;
GRANT SELECT, INSERT ON rate_plans, rate_rows, usage_lines, ledger_entries, invoices, invoice_lines TO azid_app;
GRANT UPDATE (spend_cap_minor) ON rate_plans TO azid_app;

COMMIT;
