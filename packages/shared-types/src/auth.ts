/**
 * Auth contracts (spec 21 §6, D8-D11, ADR-0008). Every error body is `{"error": "<code>"}`.
 */
import type { UserRole } from './roles.js';

/**
 * Every API error code a client may see in Sprint 3 (`{"error": code}`). The spec 21 §6 codes plus the generic
 * ones for bearer 401 (`unauthorized`), RBAC 403 (`forbidden`), 404, 413 (16 KB JSON limit) and a detail-free 500.
 */
export type ApiErrorCode =
  | 'bad_request'
  | 'invalid_credentials'
  | 'account_disabled'
  | 'forbidden_origin'
  | 'rate_limited'
  | 'unavailable'
  | 'invalid_session'
  | 'refresh_race'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'no_extension'
  | 'conflict'
  | 'payload_too_large'
  | 'internal_error';

export interface ApiError {
  readonly error: ApiErrorCode;
}

/** Name and value of the CSRF header every `POST /auth/*` must carry (D11). Lower-case, as sent on the wire. */
export const CSRF_HEADER_NAME = 'x-azid-csrf';
export const CSRF_HEADER_VALUE = '1';

/** Refresh cookie (D9): `azid_rt=v1.<tenantId>.<base64url 32 bytes>`, HttpOnly, SameSite=Strict, Path=/auth. */
export const REFRESH_COOKIE_NAME = 'azid_rt';
export const REFRESH_COOKIE_PATH = '/auth';

/** Web: `navigator.locks` name that serializes refresh across tabs, and the logout broadcast channel (§10). */
export const AUTH_REFRESH_LOCK_NAME = 'azid-auth-refresh';
export const AUTH_BROADCAST_CHANNEL = 'azid-auth';

/** `POST /auth/login` body. The server trims and lower-cases the email. */
export interface LoginRequest {
  /** 3..255 characters. */
  readonly email: string;
  /** 1..1024 characters. */
  readonly password: string;
}

/** The logged-in User as the web app sees it. */
export interface AuthUser {
  readonly id: string;
  readonly tenantId: string;
  readonly tenantSlug: string;
  readonly role: UserRole;
  readonly firstName: string;
  readonly lastName: string;
  /** The Extension number, e.g. `"1001"`, or null when the User has none (e.g. a Supervisor). */
  readonly extension: string | null;
}

/** 200 body of `POST /auth/login` and `POST /auth/refresh` (the refresh also rotates the cookie). */
export interface AuthSessionResponse {
  /** HS256 access JWT, 15 min. Held in memory only by the web app. */
  readonly accessToken: string;
  /** ISO-8601. */
  readonly accessTokenExpiresAt: string;
  readonly user: AuthUser;
}

export type LoginResponse = AuthSessionResponse;
export type RefreshResponse = AuthSessionResponse;

/** `GET /auth/me` (bearer). */
export interface MeResponse {
  readonly user: AuthUser;
}

/** Why a Session ended. Mirrors the Prisma `SessionRevokeReason` enum. */
export const SessionRevokeReason = {
  LOGOUT: 'LOGOUT',
  REFRESH_REUSE: 'REFRESH_REUSE',
  USER_DISABLED: 'USER_DISABLED',
  ADMIN: 'ADMIN',
} as const;

export type SessionRevokeReason = (typeof SessionRevokeReason)[keyof typeof SessionRevokeReason];
