-- Sprint 8 follow-up (vault 30 §3 and §8): the composite foreign key from call_dispositions to campaign_contacts.
-- The sprint8_dispositions migration could not add it, because campaign_contacts had no (tenant_id, id) key.
-- Runs as azid_owner in ONE transaction. Adds no table, no column, no policy and no grant.
-- ON DELETE RESTRICT, not CASCADE: a disposition is a record of a call, so a contact with recorded outcomes is not
-- deleted. This matches the campaign FK in the sprint8_dispositions migration. The FK check ignores RLS, so the
-- pairing (tenant_id, contact_id) also refuses a contact that belongs to another tenant.
BEGIN;

-- Target of the composite FK. `id` is already unique, so this only pairs it with the tenant.
CREATE UNIQUE INDEX "campaign_contacts_tenant_id_id_key" ON "campaign_contacts"("tenant_id", "id");

ALTER TABLE "call_dispositions" ADD CONSTRAINT "call_dispositions_tenant_id_contact_id_fkey"
  FOREIGN KEY ("tenant_id", "contact_id") REFERENCES "campaign_contacts"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
