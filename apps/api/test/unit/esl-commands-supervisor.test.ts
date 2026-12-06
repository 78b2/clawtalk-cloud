// Spec 25 (Sprint 7 tasks 7.5-7.7): supervisor listen / whisper / barge on the closed ESL command surface (U).
// Every argument is checked before anything is sent; the target is a channel UUID, the supervisor is a tenant SIP User.
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { EslCommands } from '../../src/modules/telephony/esl/esl-commands.js';

const NODE = '127.0.0.1:8021';
const DIAL = 'sofia/internal/devtest-1100@azidtalk.local;fs_path=sip:10.0.10.10:5060';
const SUP = { tenantSlug: 'devtest', sipUser: 'devtest-1100' } as const;

function harness() {
  const api = vi.fn<(node: string, cmd: string) => Promise<string>>(async () => '+OK');
  const bgapi = vi.fn<(node: string, cmd: string) => Promise<string>>(async () => '+OK Job-UUID: 1');
  return { api, bgapi, cmds: new EslCommands({ api, bgapi }) };
}

describe('EslCommands supervisor intervention (spec 25)', () => {
  it('listen dials the supervisor through Kamailio and eavesdrops on the agent channel, as bgapi only', async () => {
    const { api, bgapi, cmds } = harness();
    const target = randomUUID();
    await cmds.listen(NODE, { ...SUP, targetUuid: target });
    expect(bgapi).toHaveBeenCalledTimes(1);
    expect(bgapi).toHaveBeenCalledWith(NODE, `originate {eavesdrop_indicate_failed=true,eavesdrop_enable_dtmf=false}${DIAL} &eavesdrop(${target})`);
    expect(api).not.toHaveBeenCalled();
  });

  it('whisper sets the whisper flag on the supervisor leg only, never on the agent or the caller', async () => {
    const { api, bgapi, cmds } = harness();
    const target = randomUUID();
    await cmds.whisper(NODE, { ...SUP, targetUuid: target });
    expect(bgapi).toHaveBeenCalledWith(
      NODE,
      `originate {eavesdrop_indicate_failed=true,eavesdrop_enable_dtmf=false,eavesdrop_whisper_bleg=true}${DIAL} &eavesdrop(${target})`,
    );
    expect(bgapi.mock.calls.every(([, cmd]) => !cmd.includes('uuid_setvar'))).toBe(true);
    expect(api).not.toHaveBeenCalled();
  });

  it('barge joins the supervisor as a three_way participant of the agent channel', async () => {
    const { api, bgapi, cmds } = harness();
    const target = randomUUID();
    await cmds.barge(NODE, { ...SUP, targetUuid: target });
    expect(bgapi).toHaveBeenCalledWith(NODE, `originate ${DIAL} &three_way(${target})`);
    expect(api).not.toHaveBeenCalled();
  });

  it('lower-cases the channel UUID before it is spliced into the command', async () => {
    const { bgapi, cmds } = harness();
    const target = randomUUID();
    await cmds.listen(NODE, { ...SUP, targetUuid: target.toUpperCase() });
    expect(bgapi.mock.calls[0]![1]).toContain(`&eavesdrop(${target})`);
  });

  it('rejects every invalid argument for listen, whisper and barge before sending anything', async () => {
    const { api, bgapi, cmds } = harness();
    const target = randomUUID();
    const modes = [
      (node: string, opts: { tenantSlug: string; sipUser: string; targetUuid: string }) => cmds.listen(node, opts),
      (node: string, opts: { tenantSlug: string; sipUser: string; targetUuid: string }) => cmds.whisper(node, opts),
      (node: string, opts: { tenantSlug: string; sipUser: string; targetUuid: string }) => cmds.barge(node, opts),
    ];
    const bad = (over: Partial<{ node: string; tenantSlug: string; sipUser: string; targetUuid: string }>) => ({
      node: NODE,
      tenantSlug: SUP.tenantSlug,
      sipUser: SUP.sipUser,
      targetUuid: target,
      ...over,
    });
    const cases = [
      bad({ targetUuid: 'not-a-uuid' }),
      bad({ targetUuid: `${target} &system(id)` }),
      bad({ targetUuid: `${target}\nexit` }),
      bad({ targetUuid: `${target};hupall` }),
      bad({ targetUuid: '' }),
      bad({ sipUser: 'devtest-1100 x' }),
      bad({ sipUser: 'devtest-1100}' }),
      bad({ sipUser: 'devtest-11' }),
      bad({ sipUser: 'DEVTEST-1100' }),
      bad({ sipUser: 'devother-1100' }),
      bad({ tenantSlug: 'dev test' }),
      bad({ tenantSlug: 'DEVTEST' }),
      bad({ node: '127.0.0.1' }),
      bad({ node: `${NODE};hupall` }),
    ];
    for (const send of modes) {
      for (const c of cases) {
        await expect(send(c.node, { tenantSlug: c.tenantSlug, sipUser: c.sipUser, targetUuid: c.targetUuid })).rejects.toThrow(TypeError);
      }
    }
    expect(api).not.toHaveBeenCalled();
    expect(bgapi).not.toHaveBeenCalled();
  });
});
