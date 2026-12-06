// Sprint 12 audit trail: AuditService.record writes one row inside the caller's transaction, with the request context
// (request id, IP hash) when there is one, and refuses anything outside the closed contract before a write.
import { randomUUID } from 'node:crypto';
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES } from '@azidtalk/shared-types';
import { describe, expect, it, vi } from 'vitest';
import { runWithRequestContext } from '../../src/common/observability/request-context.js';
import { AuditService } from '../../src/modules/audit/audit.service.js';

type Tx = Parameters<typeof AuditService.record>[0];

function fakeTx() {
  const create = vi.fn(async () => ({}));
  return { tx: { auditEvent: { create } } as unknown as Tx, create };
}

const tenantId = randomUUID();
const actor = randomUUID();
const target = randomUUID();

describe('AuditService.record (Sprint 12 audit trail)', () => {
  it('writes one row in the caller transaction: tenant, actor, action, target, counts and the request context', async () => {
    const { tx, create } = fakeTx();
    await runWithRequestContext({ requestId: 'req-abcdef12', ipHash: 'a'.repeat(64) }, () =>
      AuditService.record(tx, {
        tenantId,
        actorUserId: actor,
        action: 'DNC_ADDED',
        targetType: 'dnc_number',
        targetId: target,
        counts: { added: 1 },
      }),
    );

    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({
      data: {
        tenantId,
        actorUserId: actor,
        action: 'DNC_ADDED',
        entityType: 'dnc_number',
        entityId: target,
        counts: { added: 1 },
        requestId: 'req-abcdef12',
        ipHash: 'a'.repeat(64),
      },
    });
  });

  it('outside an HTTP request the request id and IP hash are null, and counts default to an empty object', async () => {
    const { tx, create } = fakeTx();
    await AuditService.record(tx, { tenantId, actorUserId: null, action: 'INVOICE_ISSUED', targetType: 'invoice', targetId: target });

    expect(create).toHaveBeenCalledWith({
      data: {
        tenantId,
        actorUserId: null,
        action: 'INVOICE_ISSUED',
        entityType: 'invoice',
        entityId: target,
        counts: {},
        requestId: null,
        ipHash: null,
      },
    });
  });

  it('refuses an action outside the closed list before any write', async () => {
    const { tx, create } = fakeTx();
    await expect(
      AuditService.record(tx, { tenantId, actorUserId: actor, action: 'SOMETHING_ELSE' as never, targetType: 'user', targetId: target }),
    ).rejects.toThrow(TypeError);
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a target type outside the closed list before any write', async () => {
    const { tx, create } = fakeTx();
    await expect(
      AuditService.record(tx, { tenantId, actorUserId: actor, action: 'FLOW_SAVED', targetType: 'phone_number' as never, targetId: target }),
    ).rejects.toThrow(TypeError);
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a tenant, actor or target id that is not a UUID', async () => {
    const { tx, create } = fakeTx();
    const base = { tenantId, actorUserId: actor, action: 'FLOW_SAVED' as const, targetType: 'call_flow' as const, targetId: target };
    await expect(AuditService.record(tx, { ...base, tenantId: 'devtest' })).rejects.toThrow(TypeError);
    await expect(AuditService.record(tx, { ...base, actorUserId: 'agent-1001' })).rejects.toThrow(TypeError);
    await expect(AuditService.record(tx, { ...base, targetId: '+15550100' })).rejects.toThrow(TypeError);
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses counts that are not non-negative integers or whose key is not a plain identifier', async () => {
    const { tx, create } = fakeTx();
    const base = { tenantId, actorUserId: actor, action: 'CONTACTS_IMPORTED' as const, targetType: 'campaign' as const, targetId: target };
    await expect(AuditService.record(tx, { ...base, counts: { added: -1 } })).rejects.toThrow(TypeError);
    await expect(AuditService.record(tx, { ...base, counts: { added: 1.5 } })).rejects.toThrow(TypeError);
    await expect(AuditService.record(tx, { ...base, counts: { '+15550100': 1 } })).rejects.toThrow(TypeError);
    expect(create).not.toHaveBeenCalled();
  });

  it('the closed action list is exactly the Sprint 12 contract', () => {
    expect([...AUDIT_ACTIONS]).toEqual([
      'CAMPAIGN_DNC_ADDED',
      'CAMPAIGN_DNC_REMOVED',
      'CONTACTS_IMPORTED',
      'DID_IMPORTED',
      'DID_ORDERED',
      'DID_RELEASED',
      'DID_UPDATED',
      'DISPOSITION_RECORDED',
      'DNC_ADDED',
      'DNC_REMOVED',
      'FLOW_RESTORED',
      'FLOW_SAVED',
      'INVOICE_ISSUED',
      'SUPERVISOR_BARGE',
      'SUPERVISOR_LISTEN',
      'SUPERVISOR_WHISPER',
    ]);
  });

  it('the closed target type list is exactly the Sprint 12 contract', () => {
    expect([...AUDIT_TARGET_TYPES]).toEqual([
      'call_disposition',
      'call_flow',
      'campaign',
      'campaign_dnc',
      'did_number',
      'dnc_number',
      'invoice',
      'user',
    ]);
  });
});
