-- Sprint 12 (spec 39): the audit trail is stored, not only logged.
--
-- `audit_events` already exists (Sprint 8, 20261204110000_sprint8_campaigns) with ENABLE + FORCE RLS, a tenant policy and
-- an insert-only grant for azid_app. This migration EXTENDS that table and never recreates it:
--   * request_id and ip_hash: the correlation id of the HTTP request and a keyed hash of its client address (never the
--     address itself, never a phone number);
--   * the action and entity type become closed lists (CHECK), matching packages/shared-types AUDIT_ACTIONS and
--     AUDIT_TARGET_TYPES (an integration test compares them);
--   * a BEFORE UPDATE OR DELETE trigger: the second guard behind the missing UPDATE and DELETE grants. The trigger also
--     stops the owner, which otherwise could rewrite history.
-- Old migrations are not edited. Runs as azid_owner (DATABASE_MIGRATE_URL) in ONE transaction.
BEGIN;

-- Request correlation: a client may send X-Request-Id; the API only stores a value that matches this grammar.
ALTER TABLE "audit_events" ADD COLUMN "request_id" VARCHAR(64);
ALTER TABLE "audit_events" ADD COLUMN "ip_hash" VARCHAR(64);
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_request_id_format"
  CHECK ("request_id" IS NULL OR "request_id" ~ '^[A-Za-z0-9-]{8,64}$');
-- HMAC-SHA256 in lower-case hex (64 characters), keyed by the API. Never a raw address.
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_ip_hash_format"
  CHECK ("ip_hash" IS NULL OR "ip_hash" ~ '^[0-9a-f]{64}$');

-- Closed lists. The Sprint 8 pattern check is replaced by the exact list.
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_action_format";
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_action_closed" CHECK ("action" IN (
  'CAMPAIGN_DNC_ADDED', 'CAMPAIGN_DNC_REMOVED', 'CONTACTS_IMPORTED', 'DID_IMPORTED', 'DID_ORDERED', 'DID_RELEASED',
  'DID_UPDATED', 'DISPOSITION_RECORDED', 'DNC_ADDED', 'DNC_REMOVED', 'FLOW_RESTORED', 'FLOW_SAVED', 'INVOICE_ISSUED',
  'SUPERVISOR_BARGE', 'SUPERVISOR_LISTEN', 'SUPERVISOR_WHISPER'));
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_entity_type_closed" CHECK ("entity_type" IN (
  'call_disposition', 'call_flow', 'campaign', 'campaign_dnc', 'did_number', 'dnc_number', 'invoice', 'user'));

-- Append-only. No row may change or disappear once written. SQLSTATE 42501 (insufficient privilege), like the grants.
CREATE FUNCTION audit_events_reject_mutation() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only: % is not allowed', TG_OP USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER audit_events_append_only
  BEFORE UPDATE OR DELETE ON "audit_events"
  FOR EACH ROW EXECUTE FUNCTION audit_events_reject_mutation();

-- The runtime role keeps SELECT and INSERT only. State it explicitly, so a later grant cannot widen it silently.
REVOKE UPDATE, DELETE, TRUNCATE ON "audit_events" FROM azid_app;

COMMIT;
