// Spec 25 (Sprint 7 tasks 7.5-7.7): the FreeSWITCH eavesdrop syntax, checked against the FreeSWITCH source.
// Sources: mod_dptools eavesdrop_function (reads eavesdrop_whisper_aleg / _bleg / _enable_dtmf from the channel that runs
// &eavesdrop, i.e. the supervisor leg), three_way_function (= eavesdrop with ED_MUX_READ | ED_MUX_WRITE), and
// switch_ivr_async.c eavesdrop_callback (ED_MUX_READ feeds the target's READ_REPLACE frame, which its peer hears;
// ED_MUX_WRITE feeds the target's WRITE_REPLACE frame, which the target itself hears). Same mapping on v1.10 and master.
// So whisper-to-agent is the BLEG flag on the supervisor leg. The keypad is off for listen and whisper, because DTMF 1
// would otherwise switch the mix to the caller.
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

describe('supervisor eavesdrop syntax (spec 25, from the FreeSWITCH source)', () => {
  it('listen: eavesdrop on the agent channel, keypad off, no whisper flag, so neither party hears the supervisor', async () => {
    const { bgapi, cmds } = harness();
    const target = randomUUID();
    await cmds.listen(NODE, { ...SUP, targetUuid: target });
    expect(bgapi).toHaveBeenCalledWith(
      NODE,
      `originate {eavesdrop_indicate_failed=true,eavesdrop_enable_dtmf=false}${DIAL} &eavesdrop(${target})`,
    );
  });

  it('whisper: the whisper flag is the BLEG flag on the supervisor leg, so only the agent (the target) hears the supervisor', async () => {
    const { bgapi, cmds } = harness();
    const target = randomUUID();
    await cmds.whisper(NODE, { ...SUP, targetUuid: target });
    expect(bgapi).toHaveBeenCalledWith(
      NODE,
      `originate {eavesdrop_indicate_failed=true,eavesdrop_enable_dtmf=false,eavesdrop_whisper_bleg=true}${DIAL} &eavesdrop(${target})`,
    );
  });

  it('barge: three_way on the agent channel, which mixes the supervisor into both directions', async () => {
    const { bgapi, cmds } = harness();
    const target = randomUUID();
    await cmds.barge(NODE, { ...SUP, targetUuid: target });
    expect(bgapi).toHaveBeenCalledWith(NODE, `originate ${DIAL} &three_way(${target})`);
  });

  it('never sets the ALEG whisper flag (it mixes into the caller side) and never uses uuid_setvar on the target', async () => {
    const { api, bgapi, cmds } = harness();
    const target = randomUUID();
    await cmds.listen(NODE, { ...SUP, targetUuid: target });
    await cmds.whisper(NODE, { ...SUP, targetUuid: target });
    await cmds.barge(NODE, { ...SUP, targetUuid: target });
    for (const [, cmd] of bgapi.mock.calls) {
      expect(cmd).not.toContain('eavesdrop_whisper_aleg');
      expect(cmd).not.toContain('uuid_setvar');
    }
    expect(api).not.toHaveBeenCalled();
  });
});
