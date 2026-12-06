import type { UserRole } from './roles.js';

export type UserStatus = 'ACTIVE' | 'INVITED' | 'SUSPENDED';

export interface UserExtensionRecord {
  readonly id: string;
  readonly extensionNumber: string;
  readonly sipUser: string;
  readonly enabled: boolean;
}

export interface TenantUserRecord {
  readonly id: string;
  readonly email: string;
  readonly role: UserRole;
  readonly status: UserStatus;
  readonly firstName: string;
  readonly lastName: string;
  readonly createdAt: string;
  readonly extension: UserExtensionRecord | null;
}

export interface InviteUserRequest {
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly role: UserRole;
  readonly extensionNumber?: string | null;
  /** Optional initial password (e.g. direct provisioning); omitted creates an INVITED user. */
  readonly password?: string;
}

/** Opaque constant 202 response for POST /users/invite (closes L9 cross-tenant email oracle). */
export interface InviteUserResponse {
  readonly accepted: true;
}

export interface UpdateUserRequest {
  readonly firstName?: string;
  readonly lastName?: string;
  readonly role?: UserRole;
  readonly status?: 'ACTIVE' | 'SUSPENDED';
  readonly extensionNumber?: string | null;
  readonly extensionEnabled?: boolean;
}
