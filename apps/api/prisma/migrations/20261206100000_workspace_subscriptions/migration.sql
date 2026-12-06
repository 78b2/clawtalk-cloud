-- Self-serve workspaces and subscriptions (sprint 13). Plan limits live on the subscription row; the API reads them.
--
-- Cross-tenant work goes through three SECURITY DEFINER functions, each the narrowest possible:
--   * public_create_workspace(...)   owner azid_owner: creates one tenant + its first admin + its subscription.
--   * subscriptions_past_trial_ids() owner azid_lookup: returns tenant ids only (same pattern as outbox_tenant_ids).
--   * suspend_unpaid_tenant(uuid) / reactivate_paid_tenant(uuid, ...) owner azid_owner: one tenant per call.

CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIALING', 'ACTIVE', 'PAST_DUE', 'CANCELED');

CREATE TABLE "subscriptions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "plan_id" VARCHAR(16) NOT NULL,
  "status" "SubscriptionStatus" NOT NULL,
  "max_seats" INTEGER,
  "max_numbers" INTEGER,
  "trial_ends_at" TIMESTAMPTZ(6),
  "current_period_end" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "subscriptions_plan_check" CHECK ("plan_id" IN ('starter', 'business', 'enterprise')),
  CONSTRAINT "subscriptions_seats_check" CHECK ("max_seats" IS NULL OR "max_seats" > 0),
  CONSTRAINT "subscriptions_numbers_check" CHECK ("max_numbers" IS NULL OR "max_numbers" > 0),
  CONSTRAINT "subscriptions_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE RESTRICT
);

CREATE UNIQUE INDEX "subscriptions_tenant_key" ON "subscriptions"("tenant_id");

-- No backfill: a tenant without a subscription row is treated as unlimited (internal or legacy tenants).
-- Signup always creates one (public_create_workspace).

ALTER TABLE "subscriptions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "subscriptions" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON subscriptions FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY lookup_read ON subscriptions FOR SELECT TO azid_lookup USING (true);

-- azid_app reads and updates its own subscription. It cannot insert or delete one: creation goes through the function.
GRANT SELECT, UPDATE ON subscriptions TO azid_app;
GRANT SELECT (tenant_id, status, trial_ends_at) ON subscriptions TO azid_lookup;

-- Signup: creates the tenant, its first ADMIN user and a 14-day trial in one call. The tenant context is set for this
-- transaction only, so the inserts satisfy FORCE RLS. The caller must run this inside a transaction.
CREATE FUNCTION public_create_workspace(
  p_tenant_id uuid,
  p_slug text,
  p_name text,
  p_user_id uuid,
  p_email text,
  p_password_hash text,
  p_first_name text,
  p_last_name text,
  p_plan_id text,
  p_max_seats integer,
  p_max_numbers integer,
  p_trial_ends_at timestamptz
) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM set_config('app.current_tenant_id', p_tenant_id::text, true);
  INSERT INTO public.tenants (id, name, slug, status, updated_at)
    VALUES (p_tenant_id, p_name, p_slug, 'ACTIVE', now());
  INSERT INTO public.users (id, tenant_id, email, password_hash, role, status, first_name, last_name, updated_at)
    VALUES (p_user_id, p_tenant_id, p_email, p_password_hash, 'ADMIN', 'ACTIVE', p_first_name, p_last_name, now());
  INSERT INTO public.subscriptions (tenant_id, plan_id, status, max_seats, max_numbers, trial_ends_at)
    VALUES (p_tenant_id, p_plan_id, 'TRIALING', p_max_seats, p_max_numbers, p_trial_ends_at);
END $$;

REVOKE ALL ON FUNCTION public_create_workspace(uuid, text, text, uuid, text, text, text, text, text, integer, integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public_create_workspace(uuid, text, text, uuid, text, text, text, text, text, integer, integer, timestamptz) TO azid_app;

-- Trial sweep: ids of tenants whose trial has ended while still unpaid. Ids only, no other columns leave this function.
CREATE FUNCTION subscriptions_past_trial_ids(p_now timestamptz) RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT tenant_id FROM public.subscriptions
   WHERE status = 'TRIALING' AND trial_ends_at IS NOT NULL AND trial_ends_at <= p_now $$;

REVOKE ALL ON FUNCTION subscriptions_past_trial_ids(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION subscriptions_past_trial_ids(timestamptz) TO azid_app;

-- Suspension for non-payment: the subscription becomes PAST_DUE and the tenant SUSPENDED. Login already refuses a
-- suspended tenant (auth.service isTenantAllowedForAuth), so nobody can sign in or place calls.
CREATE FUNCTION suspend_unpaid_tenant(p_tenant_id uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM set_config('app.current_tenant_id', p_tenant_id::text, true);
  UPDATE public.subscriptions SET status = 'PAST_DUE', updated_at = now()
   WHERE tenant_id = p_tenant_id AND status IN ('TRIALING', 'ACTIVE');
  UPDATE public.tenants SET status = 'SUSPENDED', updated_at = now()
   WHERE id = p_tenant_id AND status = 'ACTIVE';
END $$;

-- Reactivation after a successful payment. The payment provider integration calls this (not built yet).
CREATE FUNCTION reactivate_paid_tenant(p_tenant_id uuid, p_period_end timestamptz) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM set_config('app.current_tenant_id', p_tenant_id::text, true);
  UPDATE public.subscriptions SET status = 'ACTIVE', current_period_end = p_period_end, updated_at = now()
   WHERE tenant_id = p_tenant_id;
  UPDATE public.tenants SET status = 'ACTIVE', updated_at = now()
   WHERE id = p_tenant_id AND status = 'SUSPENDED';
END $$;

REVOKE ALL ON FUNCTION suspend_unpaid_tenant(uuid), reactivate_paid_tenant(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION suspend_unpaid_tenant(uuid), reactivate_paid_tenant(uuid, timestamptz) TO azid_app;

-- The sweep function reads subscriptions across tenants, so it is owned by azid_lookup (SELECT via lookup_read).
GRANT CREATE ON SCHEMA public TO azid_lookup;
ALTER FUNCTION subscriptions_past_trial_ids(timestamptz) OWNER TO azid_lookup;
REVOKE CREATE ON SCHEMA public FROM azid_lookup;
