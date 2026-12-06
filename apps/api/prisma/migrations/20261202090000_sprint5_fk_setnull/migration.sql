-- A composite FK with plain SET NULL also nulls tenant_id (NOT NULL), so deleting a flow or a user that is referenced
-- would fail. Null only the reference. Prisma cannot express the column list; schema.prisma keeps `SetNull`.
ALTER TABLE "did_numbers" DROP CONSTRAINT "did_numbers_tenant_id_call_flow_id_fkey";
ALTER TABLE "did_numbers" ADD CONSTRAINT "did_numbers_tenant_id_call_flow_id_fkey" FOREIGN KEY ("tenant_id", "call_flow_id") REFERENCES "call_flows"("tenant_id", "id") ON DELETE SET NULL ("call_flow_id") ON UPDATE CASCADE;
ALTER TABLE "voicemails" DROP CONSTRAINT "voicemails_tenant_id_recipient_user_id_fkey";
ALTER TABLE "voicemails" ADD CONSTRAINT "voicemails_tenant_id_recipient_user_id_fkey" FOREIGN KEY ("tenant_id", "recipient_user_id") REFERENCES "users"("tenant_id", "id") ON DELETE SET NULL ("recipient_user_id") ON UPDATE CASCADE;
