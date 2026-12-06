import { UserRole } from '@azidtalk/shared-types';

/** Ordered tenant-scoped privilege ranks (spec 21 D16, D17). */
export const ROLE_RANK: Readonly<Record<UserRole, number>> = {
  [UserRole.AGENT]: 1,
  [UserRole.SUPERVISOR]: 2,
  [UserRole.ADMIN]: 3,
  [UserRole.SUPER_ADMIN]: 4,
};

/** Returns true when `actual` satisfies or exceeds `required` rank within the same tenant. */
export function hasMinimumRole(actual: UserRole, required: UserRole): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}
