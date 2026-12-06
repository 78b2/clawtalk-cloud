// Sprint 12 telephony completion over the wire: the real EslBridgeService against FakeEslServer (ESL framing). No
// Postgres is needed: the playback and PSTN paths never resolve a tenant slug.
//
// - The six-event subscription is unchanged. PLAYBACK_STOP is added by a second `event json` only when a playback needs
//   it, and again after every reconnect.
// - The voicemail drop resolves only after the server sends PLAYBACK_STOP for the lead leg of the call.
// - A PSTN originate goes out as one bgapi line with the closed gateway, the DID and the tenant vars.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../src/config/env.schema.js';
import type { PrismaService } from '../../src/database/prisma.service.js';
import { EslVoicemailDropPlayer } from '../../src/modules/dialer/voicemail-drop-player.js';
import { EslBridgeService } from '../../src/modules/telephony/esl/esl-bridge.service.js';
import { EslCommands, asVerifiedDid } from '../../src/modules/telephony/esl/esl-commands.js';
import { PlaybackCompletion } from '../../src/modules/telephony/esl/playback-completion.js';
import { TEST_FS_ESL_PASSWORD } from '../helpers/env.js';
import { FakeEslServer } from '../helpers/fake-esl.js';

const CALL = '9f3b1c2a-1111-4a2b-8c3d-0123456789ab';
const LEAD_LEG = '5c0d2e7f-2222-4b3c-9d4e-89abcdef0123';
const OTHER_CALL = '7a1b2c3d-3333-4e5f-8a9b-0c1d2e3f4a5b';
const TONE = 'tone_stream://%(400,200,440)';
const SIX_EVENTS = 'event json CHANNEL_CREATE CHANNEL_ANSWER CHANNEL_BRIDGE CHANNEL_HANGUP_COMPLETE BACKGROUND_JOB HEARTBEAT';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(25);
  }
  throw new Error(`waitUntil timed out after ${timeoutMs} ms`);
}

describe('telephony completion over the wire (fake ESL server)', () => {
  let esl: FakeEslServer;
  let bridge: EslBridgeService;
  let commands: EslCommands;
  let node: string;

  beforeEach(async () => {
    esl = new FakeEslServer();
    const port = await esl.start();
    node = `127.0.0.1:${port}`;
    const config = {
      get: (key: string) =>
        key === 'FS_ESL_NODES' ? [{ host: '127.0.0.1', port }] : key === 'FS_ESL_PASSWORD' ? TEST_FS_ESL_PASSWORD : undefined,
    } as unknown as ConfigService;
    bridge = new EslBridgeService(config as unknown as ConfigService<Env, true>, {} as unknown as PrismaService);
    bridge.onModuleInit();
    commands = new EslCommands({
      api: (n, c) => bridge.api(n, c),
      bgapi: (n, c) => bridge.bgapi(n, c),
    });
    await esl.waitForAuthedClients(1);
    await waitUntil(() => bridge.getStatus() === 'up');
  });

  afterEach(async () => {
    bridge.onModuleDestroy();
    await esl.stop();
  });

  it('the six-event subscription is unchanged; PLAYBACK_STOP is subscribed on demand, once per connection', async () => {
    expect(esl.commandsReceived.filter((c) => c.startsWith('event json'))).toEqual([SIX_EVENTS]);

    const completion = new PlaybackCompletion(bridge);
    await completion.prepare(node);
    await completion.prepare(node);
    expect(esl.commandsReceived.filter((c) => c.startsWith('event json'))).toEqual([SIX_EVENTS, 'event json PLAYBACK_STOP']);
  });

  it('the voicemail drop resolves only after the server sends PLAYBACK_STOP for the lead leg', async () => {
    esl.setApiHandler(() => '+OK');
    const player = new EslVoicemailDropPlayer(commands, new PlaybackCompletion(bridge));

    let settled = false;
    const drop = player.play({ node, agentCallId: CALL, audio: TONE }).then(() => {
      settled = true;
    });
    await waitUntil(() => esl.commandsReceived.some((c) => c === `api uuid_broadcast ${CALL} ${TONE} bleg`));
    await sleep(150);
    expect(settled, 'playback has not finished yet').toBe(false);

    esl.sendEvent({ 'Event-Name': 'PLAYBACK_STOP', 'Unique-ID': LEAD_LEG, variable_azid_call_id: CALL });
    await drop;
    expect(settled).toBe(true);
  });

  it('a PLAYBACK_STOP of another call or of the agent leg does not complete the drop; with none, it times out', async () => {
    esl.setApiHandler(() => '+OK');
    const player = new EslVoicemailDropPlayer(commands, new PlaybackCompletion(bridge, 400));

    const outcome = player.play({ node, agentCallId: CALL, audio: TONE }).then(
      () => 'resolved',
      (err: unknown) => err,
    );
    await waitUntil(() => esl.commandsReceived.some((c) => c.startsWith('api uuid_broadcast')));
    esl.sendEvent({ 'Event-Name': 'PLAYBACK_STOP', 'Unique-ID': LEAD_LEG, variable_azid_call_id: OTHER_CALL });
    esl.sendEvent({ 'Event-Name': 'PLAYBACK_STOP', 'Unique-ID': CALL, variable_azid_call_id: CALL });

    expect(await outcome).toMatchObject({ code: 'playback_timeout' });
  });

  it('a PSTN originate goes out as one bgapi line: closed gateway, tenant DID as caller ID, tenant vars', async () => {
    esl.setBgapiHandler(() => ({ result: '+OK' }));
    await commands.originateToNumber(node, {
      tenantSlug: 'devtest',
      sipUser: 'devtest-1001',
      gateway: 'vonage',
      destination: '+15551230001',
      callerId: asVerifiedDid('+15557654321'),
      callId: CALL,
    });

    expect(esl.bgapiCommands).toEqual([
      `originate {origination_uuid=${CALL},azid_tenant_slug=devtest,azid_call_id=${CALL},azid_sip_user=devtest-1001}` +
        `sofia/internal/devtest-1001@azidtalk.local;fs_path=sip:10.0.10.10:5060 ` +
        `&bridge({azid_tenant_slug=devtest,azid_call_id=${CALL},origination_caller_id_number=+15557654321}sofia/gateway/vonage/+15551230001)`,
    ]);
  });

  it('after the server drops the connection, PLAYBACK_STOP is subscribed again on the new connection', async () => {
    const completion = new PlaybackCompletion(bridge);
    await completion.prepare(node);

    esl.dropAllConnections();
    await waitUntil(() => bridge.getStatus() === 'down', 5_000);
    await waitUntil(() => bridge.getStatus() === 'up', 15_000);
    await completion.prepare(node);

    expect(esl.commandsReceived.filter((c) => c === 'event json PLAYBACK_STOP')).toHaveLength(2);
  });
});
