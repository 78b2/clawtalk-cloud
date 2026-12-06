// Spec 21 D21 & §11.1 ESL commands (U) — strict validation, no raw string command API.
//
// CONTRACT (QA, Sprint 3) for WP4 (`apps/api/src/modules/telephony/esl/esl-commands.ts`):
// - Exports `ESL_HANGUP_CAUSES` and `class EslCommands`:
//     hangup(node: string, uuid: string, cause?: EslHangupCause): Promise<string>
//     transfer(node: string, uuid: string, destination: string): Promise<string>
//     originateToSipUser(node: string, opts: { tenantSlug: string; sipUser: string; destination: string; callId: string }): Promise<string>
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ESL_HANGUP_CAUSES, EslCommands, type EslHangupCause } from '../../src/modules/telephony/esl/esl-commands.js';

describe('3 EslCommands (D21)', () => {
  it('validates arguments strictly and rejects injection attempts before sending', async () => {
    const api = vi.fn<(node: string, cmd: string) => Promise<string>>(async () => '+OK');
    const bgapi = vi.fn<(node: string, cmd: string) => Promise<string>>(async () => '+OK Job-UUID: 123');
    const cmds = new EslCommands({ api, bgapi });
    const uuid = randomUUID();
    const callId = randomUUID();

    // Valid calls
    await cmds.hangup('127.0.0.1:8021', uuid, 'NORMAL_CLEARING');
    expect(api).toHaveBeenCalledWith('127.0.0.1:8021', `uuid_kill ${uuid} NORMAL_CLEARING`);

    await cmds.transfer('127.0.0.1:8021', uuid, '9196');
    expect(api).toHaveBeenCalledWith('127.0.0.1:8021', `uuid_transfer ${uuid} 9196 XML azidtalk_routing`);

    await cmds.originateToSipUser('127.0.0.1:8021', {
      tenantSlug: 'devtest',
      sipUser: 'devtest-1001',
      destination: '9196',
      callId,
    });
    expect(bgapi).toHaveBeenCalledTimes(1);
    const origCmd = bgapi.mock.calls[0]![1];
    expect(origCmd).toContain('azid_tenant_slug=devtest');
    expect(origCmd).toContain(`azid_call_id=${callId}`);
    expect(origCmd).toContain('azid_sip_user=devtest-1001');
    expect(origCmd).toContain('9196 XML azidtalk_routing');

    api.mockClear();
    bgapi.mockClear();

    // Injection & invalid inputs
    for (const badUuid of ['not-a-uuid', `${uuid}\nexit`, `${uuid} a`, `${uuid};hupall`]) {
      await expect(cmds.hangup('127.0.0.1:8021', badUuid)).rejects.toThrow();
      await expect(cmds.transfer('127.0.0.1:8021', badUuid, '9196')).rejects.toThrow();
    }
    await expect(cmds.hangup('127.0.0.1:8021', uuid, 'NORMAL_CLEARING\nshutdown' as EslHangupCause)).rejects.toThrow();
    await expect(cmds.hangup('127.0.0.1:8021', uuid, 'BAD_CAUSE' as EslHangupCause)).rejects.toThrow();
    expect(ESL_HANGUP_CAUSES).toContain('NORMAL_CLEARING');

    for (const badDest of ['x\nexit', 'a b', 'u;hupall', '12', '1234567', '']) {
      await expect(cmds.transfer('127.0.0.1:8021', uuid, badDest)).rejects.toThrow();
      await expect(
        cmds.originateToSipUser('127.0.0.1:8021', { tenantSlug: 'devtest', sipUser: 'devtest-1001', destination: badDest, callId }),
      ).rejects.toThrow();
    }
    // Cross-tenant sipUser mismatch rejected
    await expect(
      cmds.originateToSipUser('127.0.0.1:8021', { tenantSlug: 'devtest', sipUser: 'devother-1001', destination: '9196', callId }),
    ).rejects.toThrow();
    expect(api).not.toHaveBeenCalled();
    expect(bgapi).not.toHaveBeenCalled();
  });
});
