// Spec 21 §11.3 Smoke — Kamailio dialog unit (F2 WSS connection/user binding on in-dialog requests).
// Kamailio unit: infra/kamailio/routes/dialog.cfg
// Probe slot: PROBE_IPS.f2BindEdge (helpers/probe-ips.ts).
import { afterEach, beforeAll, expect, it } from 'vitest';
import { describeWithDocker, ensureStackUp } from '../helpers/docker.js';
import { PROBE_IPS } from '../helpers/probe-ips.js';
import {
  ephemeral,
  flushBans,
  fsChannelCount,
  kamailioSecret,
  probe,
  uniqueSipUser,
  waitNoFsChannels,
  wssTarget,
} from '../helpers/stack.js';

await describeWithDocker('3.2 Smoke: Kamailio dialog binding (F2)', () => {
  beforeAll(async () => {
    const up = await ensureStackUp();
    if (up.code !== 0) throw new Error(`stack did not come up: ${up.stderr}`);
  });

  afterEach(async () => {
    await flushBans();
  });

  it('F2: second WSS connection (same user or forged From) sending in-dialog BYE -> 403 and dialog stays up; legit INFO & BYE -> 200', async () => {
    await waitNoFsChannels(10_000);
    const cred = ephemeral(uniqueSipUser('devtest'), kamailioSecret(), 600);
    const forgedUser = uniqueSipUser('devother');

    type Reply = { status: number | null; reason: string | null; server: string | null; provisional: number[] };
    const r = await probe<{
      invite: Array<number | null>;
      hijackSame?: Reply;
      hijackForged?: Reply;
      legitInfo?: Reply;
      legitBye?: Reply;
    }>(PROBE_IPS.f2BindEdge, {
      cmd: 'f2-dialog-hijack',
      ...wssTarget(),
      ...cred,
      forgedUser,
      target: '9196',
    });

    await waitNoFsChannels(10_000);
    const j = JSON.stringify(r);
    expect(r.invite, j).toEqual([401, 200]);
    expect(r.hijackSame?.status, j).toBe(403);
    expect(r.hijackSame?.server ?? '', j).toMatch(/kamailio/i);
    expect(r.hijackForged?.status, j).toBe(403);
    expect(r.hijackForged?.server ?? '', j).toMatch(/kamailio/i);
    expect(r.legitInfo?.status, j).toBe(200);
    expect(r.legitInfo?.server ?? '', j).not.toMatch(/kamailio/i);
    expect(r.legitBye?.status, j).toBe(200);
    expect(await fsChannelCount()).toBe(0);
  }, 120_000);
});
