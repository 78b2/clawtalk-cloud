import { z } from 'zod';

/** A tenant id is an RFC 9562 UUID. Validated before it ever reaches the database (ADR-0003). */
export const tenantIdSchema = z.uuid().brand<'TenantId'>();

export type TenantId = z.infer<typeof tenantIdSchema>;

/** Thrown when a tenant id is not a UUID. Deliberately does not echo the rejected value. */
export class InvalidTenantIdError extends Error {
  constructor() {
    super('tenantId must be a UUID');
    this.name = 'InvalidTenantIdError';
  }
}

/** Returns the validated tenant id, or throws `InvalidTenantIdError`. Never touches the database. */
export function parseTenantId(value: unknown): TenantId {
  const result = tenantIdSchema.safeParse(value);
  if (!result.success) throw new InvalidTenantIdError();
  return result.data;
}
