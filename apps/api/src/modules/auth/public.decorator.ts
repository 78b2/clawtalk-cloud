import { SetMetadata } from '@nestjs/common';

/** Metadata key read by the global `AuthGuard` through `Reflector`. */
export const IS_PUBLIC_KEY = 'isPublic';

/**
 * Opts a route or controller out of the global `AuthGuard` (spec 21 D17).
 * Every route without it requires a valid HS256 `typ:'access'` bearer token, so new routes fail closed.
 */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
