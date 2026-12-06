import { type CustomDecorator, SetMetadata } from '@nestjs/common';
import type { UserRole } from '@azidtalk/shared-types';

/** Metadata key read by `AuthGuard` through `Reflector` (spec 21 D16, D17). */
export const ROLES_KEY = 'azid:minRole';

/** Requires the authenticated user to hold at least `minRole` within their tenant. */
export const Roles = (minRole: UserRole): CustomDecorator<string> => SetMetadata(ROLES_KEY, minRole);
