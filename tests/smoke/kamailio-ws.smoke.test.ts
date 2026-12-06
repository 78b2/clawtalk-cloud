// Spec 21 §11.3 Smoke — Kamailio WS unit (L-c per-IP WebSocket handshake fixed-window rate limit).
// Kamailio unit: infra/kamailio/routes/ws.cfg
// Probe slots: PROBE_IPS.wsRateEdge, PROBE_IPS.wsRateOtherEdge (helpers/probe-ips.ts).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { compose, describeWithDocker, ensureStackUp, exec } from '../helpers/docker.js';
import { PROBE_IPS } from '../helpers/probe-ips.js';
import { fromRoot } from '../helpers/repo.js';
import { WSS_PORT, flushBans, hostProbe, kamailioDefines, out, probe, stackMode, webOrigin, wssTarget } from '../helpers/stack.js';

await describeWithDocker('3.3 Smoke: Kamailio WS rate limit (L-c)', () => {
  beforeAll(async () => {
    const up = await ensureStackUp();
    if (up.code !== 0) throw new Error(`stack did not come up: ${up.stderr}`);
  });

  afterEach(async () => {
    await flushBans();
  });

  // Spec 21 §7 step 1 / D26: the split into `#!include_file "routes/<unit>.cfg"` must parse in the running image
  // (S2: include paths resolve relative to the main cfg, so the routes mount must be in place).
  it('Split: `kamailio -c` on the mounted config passes, and every route unit is mounted', async () => {
    const check = await exec('kamailio', ['kamailio', '-c', '-f', '/etc/kamailio/kamailio.cfg'], 60_000);
    expect(check.code, out(check)).toBe(0);
    expect(out(check)).toMatch(/config file ok/i);
    const ls = await exec('kamailio', ['ls', '/etc/kamailio/routes'], 30_000);
    expect(ls.code, out(ls)).toBe(0);
    for (const unit of ['reqinit.cfg', 'auth.cfg', 'routing.cfg', 'dialog.cfg', 'media.cfg', 'ws.cfg']) {
      expect(ls.stdout.split(/\s+/), unit).toContain(unit);
    }
  });

  it('L-c: 301st WS handshake within 60 s -> 429; another IP stays 101', async () => {
    await flushBans();
    const { statuses } = await probe<{ statuses: Array<number | null> }>(
      PROBE_IPS.wsRateEdge,
      { cmd: 'ws-burst', host: wssTarget().host, port: WSS_PORT, origin: webOrigin(), count: 301 },
      180_000,
    );
    expect(statuses).toHaveLength(301);
    expect(
      statuses.slice(0, 300).every((s) => s === 101),
      `expected first 300 to be 101`,
    ).toBe(true);
    expect(statuses[300]).toBe(429);

    const other = await probe<{ status: number | null }>(PROBE_IPS.wsRateOtherEdge, {
      cmd: 'ws-upgrade',
      ...wssTarget(),
    });
    expect(other.status).toBe(101);
  }, 180_000);

  it('dev mode: published 7443 from host gateway is exempt from WS handshake rate limit', async (ctx) => {
    if ((await stackMode()) !== 'dev') {
      ctx.skip();
      return;
    }
    expect(await kamailioDefines()).toMatch(/DEV_NAT_EXEMPT/);
    await flushBans();
    const { statuses } = await hostProbe<{ statuses: Array<number | null> }>({
      cmd: 'ws-burst',
      host: '127.0.0.1',
      port: WSS_PORT,
      origin: webOrigin(),
      servername: 'localhost',
      count: 301,
    });
    expect(statuses).toHaveLength(301);
    expect(statuses.every((s) => s === 101)).toBe(true);
  }, 180_000);

  it('base mode: Docker gateway IP is also rate-limited at 301st WS handshake -> 429', async (ctx) => {
    if ((await stackMode()) !== 'base') {
      ctx.skip();
      return;
    }
    expect(await kamailioDefines()).not.toMatch(/DEV_NAT_EXEMPT/);
    const dir = mkdtempSync(path.join(os.tmpdir(), 'azid-ws-limit-'));
    const override = path.join(dir, 'ws-publish.yaml');
    writeFileSync(override, `services:\n  kamailio:\n    ports: ['127.0.0.1:${WSS_PORT}:${WSS_PORT}/tcp']\n`);
    const base = ['-f', fromRoot('compose.yaml')];
    try {
      const up = await compose([...base, '-f', override, 'up', '-d', '--no-deps', '--wait', 'kamailio'], { timeoutMs: 300_000 });
      expect(up.code, out(up)).toBe(0);
      await flushBans();
      const { statuses } = await hostProbe<{ statuses: Array<number | null> }>({
        cmd: 'ws-burst',
        host: '127.0.0.1',
        port: WSS_PORT,
        origin: webOrigin(),
        servername: 'localhost',
        count: 301,
      });
      expect(statuses).toHaveLength(301);
      const non101 = statuses
        .slice(0, 300)
        .map((s, i) => [i, s])
        .filter(([, s]) => s !== 101);
      expect(non101, `non-101 in first 300: ${JSON.stringify(non101)}; last=${String(statuses[300])}`).toEqual([]);
      expect(statuses[300]).toBe(429);
    } finally {
      await flushBans().catch(() => undefined);
      await compose([...base, 'up', '-d', '--no-deps', '--wait', 'kamailio'], { timeoutMs: 300_000 });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 600_000);
});
