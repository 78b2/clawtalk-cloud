// Spec 20 §10.4 — E2E scenarios 1–13 (Playwright 1.65.1, Chromium, fake media).
// Browser side: the /dev/call page contract (support/phone.ts). Server side: docker compose exec into
// kamailio (kamcmd), rtpengine (rtpengine-ctl) and freeswitch (fs_cli). Audio is asserted, never assumed.
import { expect, test } from '@playwright/test';
import { SERVICE_IPS } from '../helpers/probe-ips.js';
import {
  API_SHORT_TTL_URL,
  API_TURNS_ONLY_URL,
  WEB_PROD_URL,
  call,
  callEstablished,
  energyDelta,
  expectRelayedOpusAudio,
  getStats,
  hangup,
  openRegistered,
  phoneProp,
  status,
} from './support/phone.js';
import {
  expectNoLeftovers,
  flushTestRevocations,
  fsAzidStats,
  fsCallsCount,
  fsChannels,
  fsUuidKill,
  kamUlDump,
  kamUlRm,
  restartKamailio,
  rtpengineSessionCount,
  rtpengineSessionDetails,
  rtpenginePorts,
  waitFor,
} from './support/stack.js';

// Sequential via `workers: 1` (shared server state), but NOT serial mode: one failing scenario must not skip the rest.

test.beforeEach(async () => {
  await flushTestRevocations();
  for (const aor of ['devtest-1001', 'devtest-1002', 'devother-1002']) await kamUlRm(aor);
});

test.afterEach(async ({}, testInfo) => {
  // Every scenario must leave the media plane empty; a leak fails the scenario that caused it.
  // Skipped when the scenario already failed, so the first (real) error is the one reported.
  if (testInfo.status !== testInfo.expectedStatus) return;
  await expectNoLeftovers(30_000);
});

/** Scenario 2 body, reused by 5 (TURN-TLS) and 11 (after the Kamailio restart). */
async function echoWithAudio(page: import('@playwright/test').Page, opts: { relayProtocol?: string } = {}): Promise<void> {
  const since = new Date().toISOString();
  await callEstablished(page, 'call-9196');
  await page.waitForTimeout(6_000);

  // Browser: real, relayed opus audio coming back from the echo.
  const s = await expectRelayedOpusAudio(page, { packets: 200, energy: 0.01 });
  if (opts.relayProtocol) expect(s.relayProtocol, 'local relay candidate protocol').toBe(opts.relayProtocol);

  // rtpengine: exactly one session, carrying packets on both edge (10.0.20.20) and voice (10.0.10.20) [U format].
  const RTP_EDGE = SERVICE_IPS.rtpengineEdge;
  const RTP_VOICE = SERVICE_IPS.rtpengineVoice;
  expect(await rtpengineSessionCount()).toBe(1);
  const [detail] = await rtpengineSessionDetails();
  expect(detail, 'rtpengine session detail').toBeDefined();
  expect(detail).toContain(RTP_EDGE);
  expect(detail).toContain(RTP_VOICE);
  const ports = rtpenginePorts(detail!);
  const edgeIn = ports.filter((p) => p.local.startsWith(`${RTP_EDGE}:`) && p.packets > 0);
  const voiceIn = ports.filter((p) => p.local.startsWith(`${RTP_VOICE}:`) && p.packets > 0);
  expect(edgeIn.length, `edge (${RTP_EDGE}) port with packets > 0 in:\n${detail}`).toBeGreaterThan(0);
  expect(voiceIn.length, `voice (${RTP_VOICE}) port with packets > 0 in:\n${detail}`).toBeGreaterThan(0);

  // FreeSWITCH: one channel, opus.
  const channels = await fsChannels();
  expect(channels).toHaveLength(1);
  const uuid = channels[0]!.uuid;
  expect(String(channels[0]!.read_codec).toLowerCase()).toBe('opus');

  await hangup(page);
  await expect(status(page)).toHaveText('terminated');

  // After hangup: AZID_STATS from the api_hangup_hook, then nothing left within 5 s.
  const stats = await waitFor(
    'AZID_STATS log line',
    () => fsAzidStats(uuid, since),
    (v) => v !== undefined,
    10_000,
  );
  expect(stats!.in).toBeGreaterThan(200);
  expect(stats!.out).toBeGreaterThan(200);
  await waitFor('rtpengine session gone', rtpengineSessionCount, (n) => n === 0, 5_000);
  await waitFor('FS has 0 channels', fsChannels, (c) => c.length === 0, 5_000);
}

test('1. Register: status registered and kamcmd ul.dump shows devtest-1001', async ({ context }) => {
  const page = await openRegistered(context, { tenant: 'devtest', extension: '1001' });
  await expect(status(page)).toHaveText('registered');
  const dump = await waitFor('usrloc entry', kamUlDump, (d) => d.includes('devtest-1001'), 10_000);
  expect(dump).toContain('devtest-1001');
});

test('2. Echo with audio: 9196 for 6 s, relayed opus both ways, clean teardown', async ({ context }) => {
  const page = await openRegistered(context, { tenant: 'devtest', extension: '1001' });
  await echoWithAudio(page);
});

test('3. Echo negative control: mic track disabled, energy delta stays below 0.001 over 3 s', async ({ context }) => {
  const page = await openRegistered(context, { tenant: 'devtest', extension: '1001' });
  await callEstablished(page, 'call-9196');
  await page.waitForTimeout(2_000);

  // Positive half first: with the mic live, the echo carries the fake device's tone.
  const live = await energyDelta(page, 3_000);
  expect(live.energy, 'energy with mic live').toBeGreaterThan(0.01);

  // Disable the mic: the echo now has nothing to return. Packets keep flowing (the path is up), energy must not.
  await page.getByTestId('mute').click();
  await page.waitForTimeout(1_000); // drain the jitter buffer of pre-mute audio
  const muted = await energyDelta(page, 3_000);
  expect(muted.packets, 'RTP still flowing while muted').toBeGreaterThan(50);
  expect(muted.energy, 'energy with mic disabled (proves the energy is our echo)').toBeLessThan(0.001);

  await hangup(page);
  await expect(status(page)).toHaveText('terminated');
});

test('4. Tone 9197 with the mic muted: energy above 0.01', async ({ context }) => {
  const page = await openRegistered(context, { tenant: 'devtest', extension: '1001' });
  await callEstablished(page, 'call-9197');
  await page.getByTestId('mute').click();
  await page.waitForTimeout(1_000);
  const d = await energyDelta(page, 4_000);
  expect(d.energy, 'tone energy with mic muted').toBeGreaterThan(0.01);
  const s = await getStats(page);
  expect(s.codec.toLowerCase()).toBe('audio/opus');
  expect(s.localCandidateType).toBe('relay');
  await hangup(page);
  await expect(status(page)).toHaveText('terminated');
});

test('5. TURN-TLS only: with TURN_URLS set to turns: only, scenario 2 still passes', async ({ context }) => {
  const page = await openRegistered(context, { tenant: 'devtest', extension: '1001', api: API_TURNS_ONLY_URL });
  await echoWithAudio(page, { relayProtocol: 'tls' });
});

test('6. Browser to browser: devtest-1001 calls devtest-1002 (auto-answer), devother-1002 gets no INVITE', async ({ browser }) => {
  // Separate contexts = separate fake devices and separate sip.js user agents.
  const [ctxA, ctxB, ctxX] = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  try {
    const a = await openRegistered(ctxA, { tenant: 'devtest', extension: '1001' });
    const b = await openRegistered(ctxB, { tenant: 'devtest', extension: '1002', autoAnswer: true });
    const other = await openRegistered(ctxX, { tenant: 'devother', extension: '1002', autoAnswer: true });

    await callEstablished(a, 'call-extension', '1002');
    await expect(status(b)).toHaveText('established');
    await a.waitForTimeout(6_000);

    for (const [name, p] of [
      ['devtest-1001', a],
      ['devtest-1002', b],
    ] as const) {
      const s = await getStats(p);
      expect(s.packetsReceived, `${name} packetsReceived`).toBeGreaterThan(100);
      expect(s.totalAudioEnergy, `${name} totalAudioEnergy`).toBeGreaterThan(0.01);
      expect(s.localCandidateType, `${name} relay`).toBe('relay');
    }

    // FS bridged the two legs.
    expect(await fsChannels()).toHaveLength(2);
    expect(await fsCallsCount()).toBe(1);

    // Tenant isolation: the same extension number in another tenant never rings.
    expect(await phoneProp<number>(other, 'invitesReceived')).toBe(0);
    await expect(status(other)).toHaveText('registered');

    await hangup(a);
    await expect(status(a)).toHaveText('terminated');
    await expect(status(b)).toHaveText('terminated');
  } finally {
    await Promise.all([ctxA.close(), ctxB.close(), ctxX.close()]);
  }
});

test('7. Hangup: browser BYE reaches FS; FS uuid_kill sets the browser to terminated', async ({ context }) => {
  const page = await openRegistered(context, { tenant: 'devtest', extension: '1001' });

  // Browser-initiated.
  await callEstablished(page, 'call-9196');
  await waitFor('FS channel up', fsChannels, (c) => c.length === 1, 5_000);
  await hangup(page);
  await expect(status(page)).toHaveText('terminated');
  await waitFor('FS got the BYE (0 channels)', fsChannels, (c) => c.length === 0, 5_000);

  // FS-initiated.
  await callEstablished(page, 'call-9196');
  const [ch] = await waitFor('FS channel up', fsChannels, (c) => c.length === 1, 5_000);
  await fsUuidKill(ch!.uuid);
  await expect(status(page)).toHaveText('terminated', { timeout: 10_000 });
});

test('8. CANCEL race: hang up before answer, 20 times, no stuck sessions or channels', async ({ context }) => {
  test.setTimeout(300_000);
  const page = await openRegistered(context, { tenant: 'devtest', extension: '1001' });
  for (let i = 0; i < 20; i++) {
    await call(page, 'call-9196');
    await hangup(page); // immediately: before (or crossing) the 200 OK
    await expect(status(page), `iteration ${i + 1}`).toHaveText(/^(terminated|failed)$/, { timeout: 15_000 });
  }
  await page.waitForTimeout(5_000);
  expect(await rtpengineSessionCount(), 'stuck rtpengine sessions').toBe(0);
  expect(await fsChannels(), 'stuck FS channels').toHaveLength(0);
});

test('9. Tab close mid-call: FS hangs up within 25 s and the rtpengine session is gone', async ({ context }) => {
  const page = await openRegistered(context, { tenant: 'devtest', extension: '1001' });
  await callEstablished(page, 'call-9196');
  await waitFor('FS channel up', fsChannels, (c) => c.length === 1, 5_000);
  await page.close({ runBeforeUnload: false });
  await waitFor('FS hangs up after the tab closed', fsChannels, (c) => c.length === 0, 25_000, 1_000);
  await waitFor('rtpengine session gone', rtpengineSessionCount, (n) => n === 0, 10_000);
});

test('10. Re-INVITE: audio continues and the codec stays opus', async ({ context }) => {
  const page = await openRegistered(context, { tenant: 'devtest', extension: '1001' });
  await callEstablished(page, 'call-9196');
  await page.waitForTimeout(3_000);
  await expectRelayedOpusAudio(page, { packets: 50, energy: 0.001 });

  await page.evaluate(() => (window as unknown as { __azidPhone: { reinvite(): Promise<void> } }).__azidPhone.reinvite());
  await expect(status(page)).toHaveText('established');

  const after = await energyDelta(page, 3_000);
  expect(after.packets, 'packets after re-INVITE').toBeGreaterThan(100);
  expect(after.energy, 'energy after re-INVITE').toBeGreaterThan(0.01);
  const s = await getStats(page);
  expect(s.codec.toLowerCase()).toBe('audio/opus');
  expect(String((await fsChannels())[0]?.read_codec).toLowerCase()).toBe('opus');

  await hangup(page);
  await expect(status(page)).toHaveText('terminated');
});

test('11. WS reconnect: after a Kamailio restart the browser re-registers within 30 s and 9196 has audio', async ({ context }) => {
  test.setTimeout(240_000);
  const page = await openRegistered(context, { tenant: 'devtest', extension: '1001' });
  const before = await phoneProp<number>(page, 'registrations');

  await restartKamailio();
  // usrloc is in memory (db_mode=0): the entry only comes back if the browser re-REGISTERs.
  await waitFor(
    'browser re-registered',
    () => phoneProp<number>(page, 'registrations'),
    (n) => n > before,
    30_000,
  );
  await waitFor('usrloc has devtest-1001 again', kamUlDump, (d) => d.includes('devtest-1001'), 5_000);
  await expect(status(page)).toHaveText('registered');

  await echoWithAudio(page);
});

test('12. Expired credential: with a 60 s TTL the re-REGISTER gets 401 and the status shows failed', async ({ context }) => {
  test.setTimeout(240_000);
  // expires=30: sip.js refreshes well before 60 s, then again after the credential expired.
  const page = await openRegistered(context, { tenant: 'devtest', extension: '1001', api: API_SHORT_TTL_URL, expires: 30 });
  await expect(status(page)).toHaveText('failed', { timeout: 150_000 });
  expect(await phoneProp<number | undefined>(page, 'lastRegisterStatusCode')).toBe(401);
});

test('13. Prod gate: /dev/call returns 404 in a build without the flag', async ({ request }) => {
  const prod = await request.get(`${WEB_PROD_URL}/dev/call`, { failOnStatusCode: false });
  expect(prod.status(), 'production build without NEXT_PUBLIC_AZID_DEV_TOOLS').toBe(404);
  // Control: the dev server with the flag serves the page, so the 404 above is the gate and not a missing route.
  const dev = await request.get('/dev/call', { failOnStatusCode: false });
  expect(dev.status(), 'dev server with NEXT_PUBLIC_AZID_DEV_TOOLS=1').toBe(200);
});
