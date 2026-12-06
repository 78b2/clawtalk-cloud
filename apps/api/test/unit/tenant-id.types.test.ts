// Spec 20 §10.2 start task: branded TenantId (U, type-level).
// The type assertions below are enforced by `tsc` (tenant-id.brand.test.ts compiles this file with
// test/tsconfig.types.json); at runtime they are no-ops, plus a small runtime check.
//
// CONTRACT (WP6): apps/api/src/database/tenant-id.ts
//   export const tenantIdSchema = z.uuid().brand<'TenantId'>();
//   export type TenantId = z.infer<typeof tenantIdSchema>;
//   export function parseTenantId(value: unknown): TenantId;          // throws InvalidTenantIdError
//   PrismaService.withTenant<T>(id: TenantId, fn): Promise<T>          // still validates at runtime
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { PrismaService } from '../../src/database/prisma.service.js';
import { parseTenantId, type TenantId } from '../../src/database/tenant-id.js';

const UUID = '00000000-0000-4000-8000-00000000d001';

/** Never called: only type-checked. */
export function _typeOnly(prisma: PrismaService, raw: string): void {
  // @ts-expect-error a raw string is not a TenantId
  void prisma.withTenant('raw-string', async () => 1);
  // @ts-expect-error a plain `string` variable is not a TenantId either
  void prisma.withTenant(raw, async () => 1);
  // A parsed id is accepted.
  void prisma.withTenant(parseTenantId(raw), async () => 1);
  // @ts-expect-error assigning a string literal to TenantId does not compile
  const _t: TenantId = UUID;
  void _t;
}

describe('2 TenantId brand', () => {
  it("`withTenant('raw-string')` doesn't compile, and `parseTenantId()` returns `TenantId`", () => {
    expectTypeOf(parseTenantId).returns.toEqualTypeOf<TenantId>();
    expectTypeOf<TenantId>().not.toEqualTypeOf<string>();
    expectTypeOf<string>().not.toExtend<TenantId>();
    expectTypeOf<TenantId>().toExtend<string>();
    expectTypeOf<PrismaService['withTenant']>().parameter(0).toEqualTypeOf<TenantId>();
    // Runtime: the brand is erased, the value is the UUID string.
    expect(parseTenantId(UUID)).toBe(UUID);
  });
});
