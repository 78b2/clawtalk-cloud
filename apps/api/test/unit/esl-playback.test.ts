// Playback to the lead leg (voicemail drop, Sprint 8 8.5): the closed audio alphabet is the only thing FreeSWITCH sees.
import { describe, expect, it } from 'vitest';
import { EslCommands, type EslCommandTransport } from '../../src/modules/telephony/esl/esl-commands.js';

const UUID = '9f3b1c2a-1111-4a2b-8c3d-0123456789ab';
const NODE = '10.0.10.11:8021';

function recorder() {
  const sent: string[] = [];
  const transport: EslCommandTransport = {
    api: (_node, command) => {
      sent.push(command);
      return Promise.resolve('+OK');
    },
    bgapi: () => Promise.resolve('+OK'),
  };
  return { sent, commands: new EslCommands(transport) };
}

describe('EslCommands.playToLead', () => {
  it('plays a tone to the other leg of the agent call', async () => {
    const { sent, commands } = recorder();
    await commands.playToLead(NODE, UUID, 'tone_stream://%(400,200,440)');
    expect(sent).toEqual([`uuid_broadcast ${UUID} tone_stream://%(400,200,440) bleg`]);
  });

  it('accepts the hold music and a looped tone', async () => {
    const { sent, commands } = recorder();
    await commands.playToLead(NODE, UUID, 'local_stream://moh');
    await commands.playToLead(NODE, UUID, 'tone_stream://%(800,200,440);loops=2');
    expect(sent).toHaveLength(2);
  });

  it.each([
    'tone_stream://${system(id)}',
    'tone_stream://$${esl_password}',
    'tone_stream://%(400,200,440) bleg',
    'tone_stream://%(400,200,440)\nexecute-app-name: system',
    "tone_stream://%(400,200,440)'",
    '/var/lib/freeswitch/recordings/devother/vm-1.wav',
    '',
  ])('refuses %j without sending anything', async (audio) => {
    const { sent, commands } = recorder();
    await expect(commands.playToLead(NODE, UUID, audio)).rejects.toThrow(TypeError);
    expect(sent).toEqual([]);
  });

  it('refuses a malformed call id or node', async () => {
    const { sent, commands } = recorder();
    await expect(commands.playToLead(NODE, 'not-a-uuid', 'local_stream://moh')).rejects.toThrow(TypeError);
    await expect(commands.playToLead('evil host:1', UUID, 'local_stream://moh')).rejects.toThrow(TypeError);
    expect(sent).toEqual([]);
  });
});
