-- ClawTalk Cloud is open source and self-hosted: hosted plans, trials, seat and number limits, self-serve signup and
-- the public sales form are removed. Earlier migrations stay in history; this one takes their objects away.

-- Functions owned by azid_lookup: the migration role reaches them through its SET membership.
SET ROLE azid_lookup;
DROP FUNCTION IF EXISTS subscriptions_past_trial_ids(timestamptz);
RESET ROLE;

DROP FUNCTION IF EXISTS public_create_workspace(uuid, text, text, uuid, text, text, text, text, text, integer, integer, timestamptz);
DROP FUNCTION IF EXISTS suspend_unpaid_tenant(uuid);
DROP FUNCTION IF EXISTS reactivate_paid_tenant(uuid, timestamptz);

DROP TABLE IF EXISTS subscriptions;
DROP TYPE IF EXISTS "SubscriptionStatus";

DROP TABLE IF EXISTS contact_requests;
