// Sprint 12 audit read: the keyset cursor (opaque, tamper-evident shape) and the query rules of GET /audit.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decodeAuditCursor, encodeAuditCursor, listAuditQuerySchema } from '../../src/modules/audit/audit.cursor.js';

describe('GET /audit cursor and query rules (Sprint 12)', () => {
  it('round-trips a cursor made of created_at and id', () => {
    const cursor = { createdAt: new Date('2026-12-04T10:00:00.123Z'), id: randomUUID() };
    const encoded = encodeAuditCursor(cursor);

    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeAuditCursor(encoded)).toEqual(cursor);
  });

  it('decodes garbage, a wrong shape or a non-UUID id to null, never a partial cursor', () => {
    expect(decodeAuditCursor('not a cursor!')).toBeNull();
    expect(decodeAuditCursor(Buffer.from('{"t":"yesterday"}').toString('base64url'))).toBeNull();
    expect(decodeAuditCursor(Buffer.from(JSON.stringify({ t: '2026-12-04T10:00:00.000Z', i: 'x' })).toString('base64url'))).toBeNull();
  });

  it('defaults to 50 rows and accepts limits from 1 to 100', () => {
    expect(listAuditQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(listAuditQuerySchema.parse({ limit: '25' })).toEqual({ limit: 25 });
    expect(listAuditQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(listAuditQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
  });

  it('accepts only a closed action, a UUID actor and a decodable cursor; unknown keys are refused', () => {
    expect(listAuditQuerySchema.safeParse({ action: 'DNC_ADDED' }).success).toBe(true);
    expect(listAuditQuerySchema.safeParse({ action: 'DROP TABLE' }).success).toBe(false);
    expect(listAuditQuerySchema.safeParse({ actorUserId: 'agent-1001' }).success).toBe(false);
    expect(listAuditQuerySchema.safeParse({ actorUserId: randomUUID() }).success).toBe(true);
    expect(listAuditQuerySchema.safeParse({ cursor: 'garbage!!' }).success).toBe(false);
    expect(listAuditQuerySchema.safeParse({ tenantId: randomUUID() }).success).toBe(false);
  });
});
