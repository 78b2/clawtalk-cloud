// Sprint 5 5.2-5.5: call flow schema (FreeSWITCH argument injection is the main threat) and business hours.
import { describe, expect, it } from 'vitest';
import { evaluateTimeRouter, isIvrDigits, isSafeAudioTarget, parseCallFlowDocument } from '../../src/modules/routing/flow-validation.js';

const position = { x: 0, y: 0 };
const node = (type: string, data: object, id = 'n') => ({ id, type, position, data });
const doc = (n: object, edges: object[] = []) => ({ entryNodeId: 'entry', nodes: [node('ENTRY', {}, 'entry'), n], edges });
const edge = (condition: string, id: string = condition) => ({ id, source: 'entry', target: 'n', condition });

describe('audio targets never reach FreeSWITCH expansion', () => {
  it.each([
    'tone_stream://%(400,200,440)',
    'tone_stream://%(400,200,440);%(400,200,660)',
    'tone_stream://%(800,200,440);loops=3',
    'tone_stream://v=-7;%(100,0,900.0)',
    'local_stream://moh',
  ])('accepts %s', (v) => expect(isSafeAudioTarget(v)).toBe(true));

  it.each([
    'tone_stream://${system(id)}',
    'tone_stream://%(400,200,440)${system id}',
    'tone_stream://$${esl_password}',
    'tone_stream://%(1,1,1) /etc/passwd evil_var .*',
    'tone_stream://%(1,1,1)\nexecute-app-name: system',
    "tone_stream://%(1,1,1)'",
    'tone_stream://%(1,1,1);loops=-1',
    '/var/lib/freeswitch/recordings/devother/vm-1.wav',
    '/var/lib/freeswitch/recordings/prompts/welcome-1.wav',
    '/var/lib/freeswitch/recordings/prompts/../devother/vm-1.wav',
    '/etc/freeswitch/vars.xml',
    'http://169.254.169.254/latest',
    'shell_stream://id',
    'local_stream://../x',
    '',
  ])('refuses %j', (v) => expect(isSafeAudioTarget(v)).toBe(false));

  it('refuses the document that carries one, in every audio field', () => {
    const bad = 'tone_stream://${system(id)}';
    expect(parseCallFlowDocument(doc(node('PLAYBACK', { audioSource: bad })))).toBeNull();
    expect(parseCallFlowDocument(doc(node('IVR_MENU', { promptAudio: bad })))).toBeNull();
    expect(parseCallFlowDocument(doc(node('IVR_MENU', { promptAudio: 'local_stream://moh', invalidAudio: bad })))).toBeNull();
    expect(parseCallFlowDocument(doc(node('VOICEMAIL', { greetingAudio: bad })))).toBeNull();
  });

  it('a stored free regex is dropped, so it can never be sent', () => {
    const parsed = parseCallFlowDocument(doc(node('IVR_MENU', { promptAudio: 'local_stream://moh', validRegex: '${system(id)}' })));
    expect(JSON.stringify(parsed)).not.toContain('system');
  });

  it('refuses webhook nodes, unknown hangup causes, unknown edges and ambiguous branches', () => {
    expect(parseCallFlowDocument(doc(node('WEBHOOK', { url: 'http://example.com' })))).toBeNull();
    expect(parseCallFlowDocument(doc(node('HANGUP', { cause: 'EVIL' })))).toBeNull();
    expect(parseCallFlowDocument(doc(node('HANGUP', { cause: 'USER_BUSY' })))).not.toBeNull();
    expect(parseCallFlowDocument(doc(node('HANGUP', {}), [{ ...edge('default'), target: 'ghost' }]))).toBeNull();
    expect(parseCallFlowDocument(doc(node('HANGUP', {}), [edge('default', 'a'), edge('default', 'b')]))).toBeNull();
    expect(parseCallFlowDocument({ ...doc(node('HANGUP', {})), entryNodeId: 'n' })).toBeNull();
  });

  it('IVR digits are digits only', () => {
    expect(isIvrDigits('12#')).toBe(true);
    for (const v of ['', 'a', '1\n', '${x}', '123456789']) expect(isIvrDigits(v)).toBe(false);
  });
});

describe('evaluateTimeRouter', () => {
  const at = (iso: string, windows: { days: number[]; start: string; end: string }[], holidays: string[] = []) =>
    evaluateTimeRouter({ timezone: 'Asia/Amman', windows, holidays }, new Date(iso)); // UTC+3, no DST
  const day = [{ days: [2], start: '09:00', end: '17:00' }]; // Tuesday

  it('uses the configured timezone and a half-open window', () => {
    expect(at('2026-12-01T05:59:00Z', day)).toBe('closed');
    expect(at('2026-12-01T06:00:00Z', day)).toBe('open');
    expect(at('2026-12-01T13:59:00Z', day)).toBe('open');
    expect(at('2026-12-01T14:00:00Z', day)).toBe('closed');
    expect(at('2026-12-02T08:00:00Z', day)).toBe('closed');
  });

  it('a holiday is decided by the local date and wins over an open window', () => {
    expect(at('2026-12-01T08:00:00Z', day, ['2026-12-01'])).toBe('holiday');
    expect(at('2026-12-01T22:30:00Z', day, ['2026-12-02'])).toBe('holiday');
  });

  it('an overnight window belongs to the day it starts on', () => {
    const night = [{ days: [5], start: '22:00', end: '02:00' }]; // Friday
    expect(at('2026-12-04T19:30:00Z', night)).toBe('open'); // Fri 22:30
    expect(at('2026-12-04T22:30:00Z', night)).toBe('open'); // Sat 01:30
    expect(at('2026-12-04T23:00:00Z', night)).toBe('closed'); // Sat 02:00
    expect(at('2026-12-03T22:30:00Z', night)).toBe('closed'); // Fri 01:30
  });
});
