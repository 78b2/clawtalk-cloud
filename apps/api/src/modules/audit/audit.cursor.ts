import { AUDIT_ACTIONS } from '@azidtalk/shared-types';
import { z } from 'zod';

/** The keyset position of a page: the last row returned, by its (millisecond) time and its id. */
export interface AuditCursor {
  readonly createdAt: Date;
  readonly id: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_CHARS_RE = /^[A-Za-z0-9_-]+$/;

/** An opaque, URL-safe cursor. Clients pass it back unchanged; it is not a secret. */
export function encodeAuditCursor(cursor: AuditCursor): string {
  return Buffer.from(JSON.stringify({ t: cursor.createdAt.toISOString(), i: cursor.id })).toString('base64url');
}

/** Returns the cursor, or null for anything that is not one this API issued (a tampered or foreign value). */
export function decodeAuditCursor(value: string): AuditCursor | null {
  if (!CURSOR_CHARS_RE.test(value)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { t, i } = parsed as { t?: unknown; i?: unknown };
  if (typeof t !== 'string' || typeof i !== 'string' || !UUID_RE.test(i)) return null;
  const createdAt = new Date(t);
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== t) return null;
  return { createdAt, id: i };
}

/** The query of `GET /audit`. Unknown keys are refused, so a filter can never be ignored silently. */
export const listAuditQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z
    .string()
    .max(256)
    .refine((v) => decodeAuditCursor(v) !== null, { error: 'cursor is not valid' })
    .transform((v) => decodeAuditCursor(v) as AuditCursor)
    .optional(),
  action: z.enum(AUDIT_ACTIONS).optional(),
  actorUserId: z.uuid().optional(),
});

export type ListAuditQuery = z.infer<typeof listAuditQuerySchema>;
