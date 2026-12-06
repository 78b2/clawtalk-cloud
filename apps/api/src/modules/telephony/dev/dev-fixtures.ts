import { parseTenantId, type TenantId } from '../../../database/tenant-id.js';

/**
 * Spec 20 §8 fixture tenants, seeded by `prisma/seed-dev.ts`. The dev issuer resolves a slug only through this
 * static map, so it never runs a cross-tenant query and an unknown slug never reaches the database.
 */
export const DEV_FIXTURE_TENANTS: ReadonlyMap<string, TenantId> = new Map([
  ['devtest', parseTenantId('00000000-0000-4000-8000-00000000d001')],
  ['devother', parseTenantId('00000000-0000-4000-8000-00000000d002')],
]);
