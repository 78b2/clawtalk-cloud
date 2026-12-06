// Sprint 12 telephony completion, ESL layer: PSTN originate through a named gateway (closed config, E.164 only, DID
// caller ID), and playback completion (PLAYBACK_STOP for the lead leg, bounded wait, listener always released).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EslCommands, asVerifiedDid, isE164, type EslCommandTransport } from '../../src/modules/telephony/esl/esl-commands.js';
import {
  PLAYBACK_TIMEOUT_MS,
  PlaybackCompletion,
  PlaybackTimeoutError,
  type PlaybackEventChannel,
} from '../../src/modules/telephony/esl/playback-completion.js';

const NODE = '10.0.10.11:8021';
const CALL = '9f3b1c2a-1111-4a2b-8c3d-0123456789ab';
const LEAD_LEG = '5c0d2e7f-2222-4b3c-9d4e-89abcdef0123';
const OTHER_CALL = '7a1b2c3d-3333-4e5f-8a9b-0c1d2e3f4a5b';
const DID = '+15557654321';
const LEAD = '+15551230001';

function recorder() {
  const sent: Array<{ kind: 'api' | 'bgapi'; command: string }> = [];
  const transport: EslCommandTransport = {
    api: (_node, command) => {
      sent.push({ kind: 'api', command });
      return Promise.resolve('+OK');
    },
    bgapi: (_node, command) => {
      sent.push({ kind: 'bgapi', command });
      return Promise.resolve('+OK Job-UUID: 1');
    },
  };
  return { sent, commands: new EslCommands(transport) };
}

function pstn(overrides: Partial<Parameters<EslCommands['originateToNumber']>[1]> = {}) {
  return {
    tenantSlug: 'devtest',
    sipUser: 'devtest-1001',
    gateway: 'vonage' as const,
    destination: LEAD,
    callerId: asVerifiedDid(DID),
    callId: CALL,
    ...overrides,
  };
}

describe('EslCommands.originateToNumber (PSTN through a named gateway)', () => {
  it('originates the agent leg and bridges the lead through the vonage gateway with the DID as caller ID', async () => {
    const { sent, commands } = recorder();
    await commands.originateToNumber(NODE, pstn());
    expect(sent).toEqual([
      {
        kind: 'bgapi',
        command:
          `originate {origination_uuid=${CALL},azid_tenant_slug=devtest,azid_call_id=${CALL},azid_sip_user=devtest-1001}` +
          `sofia/internal/devtest-1001@azidtalk.local;fs_path=sip:10.0.10.10:5060 ` +
          `&bridge({azid_tenant_slug=devtest,azid_call_id=${CALL},origination_caller_id_number=${DID}}sofia/gateway/vonage/${LEAD})`,
      },
    ]);
  });

  it('lower-cases the call id and never sends a line break', async () => {
    const { sent, commands } = recorder();
    await commands.originateToNumber(NODE, pstn({ callId: CALL.toUpperCase() }));
    expect(sent[0]!.command).toContain(`origination_uuid=${CALL},`);
    expect(sent[0]!.command).not.toMatch(/[\r\n]/);
  });

  it.each([
    '15551230001',
    '+0155123001',
    '+1555 123001',
    '+1555123001a',
    '+1',
    '+12345678901234567',
    '+15551230001,azid_tenant_slug=other',
    '+15551230001}sofia/internal/x',
    '${api(id)}',
    '+15551230001\nexecute-app-name: system',
    '',
  ])('refuses destination %j without sending anything', async (destination) => {
    const { sent, commands } = recorder();
    await expect(commands.originateToNumber(NODE, pstn({ destination }))).rejects.toThrow(TypeError);
    expect(sent).toEqual([]);
  });

  it.each(['telnyx_primary', 'signalwire', 'vonage/../x', 'vonage;x', '', 'VONAGE'])(
    'refuses gateway %j: only the closed config value is dialed',
    async (gateway) => {
      const { sent, commands } = recorder();
      await expect(commands.originateToNumber(NODE, pstn({ gateway: gateway as 'vonage' }))).rejects.toThrow(TypeError);
      expect(sent).toEqual([]);
    },
  );

  it('refuses a sipUser that does not belong to the tenant slug', async () => {
    const { sent, commands } = recorder();
    await expect(commands.originateToNumber(NODE, pstn({ sipUser: 'other-1001' }))).rejects.toThrow(TypeError);
    expect(sent).toEqual([]);
  });

  it('refuses a malformed node or call id', async () => {
    const { sent, commands } = recorder();
    await expect(commands.originateToNumber('evil host:1', pstn())).rejects.toThrow(TypeError);
    await expect(commands.originateToNumber(NODE, pstn({ callId: 'not-a-uuid' }))).rejects.toThrow(TypeError);
    expect(sent).toEqual([]);
  });
});

describe('caller ID value (a DID the caller has verified as owned by the tenant)', () => {
  it('accepts only E.164 values', () => {
    expect(isE164(DID)).toBe(true);
    expect(isE164('5557654321')).toBe(false);
    expect(isE164('+1555;x')).toBe(false);
    expect(() => asVerifiedDid('5557654321')).toThrow(TypeError);
    expect(() => asVerifiedDid('+1555 4321')).toThrow(TypeError);
  });
});

describe('PlaybackCompletion (PLAYBACK_STOP on the lead leg, bounded)', () => {
  let channel: FakeChannel;
  let completion: PlaybackCompletion;

  class FakeChannel implements PlaybackEventChannel {
    readonly listeners = new Set<(raw: Record<string, unknown>, node: string) => void>();
    readonly ensure = vi.fn<(node: string) => Promise<void>>(() => Promise.resolve());
    watchRawEvents(listener: (raw: Record<string, unknown>, node: string) => void): () => void {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    }
    ensurePlaybackEvents(node: string): Promise<void> {
      return this.ensure(node);
    }
    emit(raw: Record<string, unknown>, node = NODE): void {
      for (const l of [...this.listeners]) l(raw, node);
    }
  }

  const stop = (leg: string, call: string): Record<string, unknown> => ({
    'Event-Name': 'PLAYBACK_STOP',
    'Unique-ID': leg,
    variable_azid_call_id: call,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    channel = new FakeChannel();
    completion = new PlaybackCompletion(channel);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves when the lead leg of this call reports PLAYBACK_STOP', async () => {
    const watch = completion.watch(NODE, CALL);
    let done = false;
    void watch.stopped.then(() => (done = true));
    channel.emit(stop(LEAD_LEG, CALL));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    watch.dispose();
  });

  it('ignores a PLAYBACK_STOP of the agent leg itself, another call, another node and other events', async () => {
    const watch = completion.watch(NODE, CALL);
    let done = false;
    void watch.stopped.then(() => (done = true));
    channel.emit(stop(CALL, CALL));
    channel.emit(stop(LEAD_LEG, OTHER_CALL));
    channel.emit(stop(LEAD_LEG, CALL), '10.0.10.12:8021');
    channel.emit({ 'Event-Name': 'CHANNEL_HANGUP_COMPLETE', 'Unique-ID': LEAD_LEG, variable_azid_call_id: CALL });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    watch.dispose();
  });

  it('rejects with PlaybackTimeoutError after the bound, and releases its listener', async () => {
    const watch = completion.watch(NODE, CALL, 5_000);
    const outcome = watch.stopped.then(
      () => 'resolved',
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(4_999);
    expect(channel.listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBeInstanceOf(PlaybackTimeoutError);
    expect(channel.listeners.size).toBe(0);
  });

  it('dispose releases the listener and the timer, so nothing is left behind', async () => {
    const watch = completion.watch(NODE, CALL);
    expect(channel.listeners.size).toBe(1);
    watch.dispose();
    expect(channel.listeners.size).toBe(0);
    channel.emit(stop(LEAD_LEG, CALL));
    await vi.advanceTimersByTimeAsync(PLAYBACK_TIMEOUT_MS * 2);
    expect(channel.listeners.size).toBe(0);
  });

  it('the default bound is one minute, and is a finite number', () => {
    expect(PLAYBACK_TIMEOUT_MS).toBe(60_000);
  });

  it('refuses a malformed call id before any listener is registered', () => {
    expect(() => completion.watch(NODE, 'not-a-uuid')).toThrow(TypeError);
    expect(channel.listeners.size).toBe(0);
  });

  it('prepare subscribes the channel to PLAYBACK_STOP on that node', async () => {
    await completion.prepare(NODE);
    expect(channel.ensure).toHaveBeenCalledWith(NODE);
  });
});
