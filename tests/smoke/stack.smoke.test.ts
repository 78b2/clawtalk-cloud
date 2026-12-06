// Spec 19 §8 1.2 Smoke (S) — against the full compose stack.
import { createSocket } from 'node:dgram';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, expect, it } from 'vitest';
import {
  canConnect,
  compose,
  composePs,
  containerId,
  containerIpsByNetwork,
  describeWithDocker,
  ensureStackUp,
  eslDenied,
  eslProbe,
  exec,
  execSh,
  httpFromContainer,
  publishedPorts,
  rootEnv,
  signS3Get,
} from '../helpers/docker.js';
import { SERVICE_IPS } from '../helpers/probe-ips.js';
import { EXPECTED_SERVICES, SPEC_ENV_KEYS, SECRET_KEYS, readRepoFile, repoFileExists, run } from '../helpers/repo.js';

const out = (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`;

const DATA_PLANE_SERVICES = ['postgres', 'redis', 'clickhouse', 'garage', 'freeswitch'] as const;
const REDIS_VOICE_IP = SERVICE_IPS.redisVoice;
const FS_VOICE_IP = SERVICE_IPS.freeswitchVoice;

/** Sends a STUN Binding Request (RFC 5389) over UDP and resolves with the response message type. */
function stunBinding(host: string, port: number, timeoutMs = 3000): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = createSocket('udp4');
    const req = Buffer.alloc(20);
    req.writeUInt16BE(0x0001, 0); // Binding Request
    req.writeUInt16BE(0, 2);
    req.writeUInt32BE(0x2112a442, 4); // magic cookie
    for (let i = 8; i < 20; i++) req[i] = Math.floor(Math.random() * 256);
    const timer = setTimeout(() => {
      sock.close();
      reject(new Error('no STUN response'));
    }, timeoutMs);
    sock.on('message', (msg) => {
      clearTimeout(timer);
      sock.close();
      resolve(msg.readUInt16BE(0));
    });
    sock.send(req, port, host);
  });
}

await describeWithDocker('1.2 Smoke: compose stack', () => {
  beforeAll(async () => {
    await ensureStackUp();
  });

  it('`up -d --wait` exits 0 with all 8 services healthy', async () => {
    const up = await ensureStackUp();
    expect(up.code, out(up)).toBe(0);
    const ps = await composePs();
    for (const name of EXPECTED_SERVICES) {
      const entry = ps.find((p) => p.Service === name);
      expect(entry, `${name} not running`).toBeTruthy();
      expect(entry!.State, name).toBe('running');
      expect(entry!.Health, `${name} health`).toBe('healthy');
    }
  });

  it('`compose config` fails and names the variable when `FS_ESL_PASSWORD` is missing', async () => {
    // Isolated env file: every secret filled with a dummy except FS_ESL_PASSWORD; host env scrubbed of all keys.
    const dir = mkdtempSync(path.join(os.tmpdir(), 'azid-compose-config-'));
    try {
      const lines = readRepoFile('.env.example')
        .split(/\r?\n/)
        .map((l) => {
          const key = l.split('=')[0]!;
          if ((SECRET_KEYS as readonly string[]).includes(key) && key !== 'FS_ESL_PASSWORD') return `${key}=dummy-${key.toLowerCase()}`;
          return key === 'FS_ESL_PASSWORD' ? '' : l;
        });
      const envFile = path.join(dir, 'missing-fs.env');
      writeFileSync(envFile, lines.join('\n'));
      const env = { ...process.env };
      for (const k of SPEC_ENV_KEYS) delete env[k];
      // Explicit -f for both files (relative COMPOSE_FILE from a temp env file would resolve ambiguously).
      const files = ['-f', 'compose.yaml', ...(repoFileExists('compose.dev.yaml') ? ['-f', 'compose.dev.yaml'] : [])];
      const res = await compose([...files, '--env-file', envFile, 'config', '--quiet'], { env });
      expect(res.code, 'compose config must fail').not.toBe(0);
      expect(res.stderr).toContain('FS_ESL_PASSWORD');
      // Control: the same file with the variable set is valid.
      writeFileSync(envFile, [...lines, 'FS_ESL_PASSWORD=dummy-fs'].join('\n'));
      const ok = await compose([...files, '--env-file', envFile, 'config', '--quiet'], { env });
      expect(ok.code, out(ok)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('postgres reports 18.7', async () => {
    const res = await exec('postgres', ['psql', '-U', 'postgres', '-d', 'azidtalk', '-tAc', 'SHOW server_version']);
    expect(res.code, out(res)).toBe(0);
    expect(res.stdout.trim()).toMatch(/^18\.7(\s|$|\b)/);
  });

  it('redis returns `NOAUTH` to an unauthenticated PING', async () => {
    const res = await execSh('redis', 'unset REDISCLI_AUTH; redis-cli -h 127.0.0.1 ping');
    expect(out(res)).toContain('NOAUTH');
    // Control: the API's ACL user answers PONG (spec 20 D8 replaced REDIS_PASSWORD with named ACL users).
    const authed = await execSh(
      'redis',
      'REDISCLI_AUTH="$REDIS_API_PASSWORD" redis-cli --no-auth-warning --user azid_api -h 127.0.0.1 ping',
    );
    expect(out(authed)).toContain('PONG');
  });

  it('clickhouse version starts with `26.3.69`', async () => {
    const res = await execSh(
      'clickhouse',
      'clickhouse-client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" -q "SELECT version()"',
    );
    expect(res.code, out(res)).toBe(0);
    expect(res.stdout.trim()).toMatch(/^26\.3\.69/);
  });

  it('garage: the default key lists the bucket, and anonymous ListBuckets is denied', async () => {
    const env = rootEnv();
    const toml = repoFileExists('infra', 'garage', 'garage.toml') ? readRepoFile('infra', 'garage', 'garage.toml') : '';
    const region = /s3_region\s*=\s*"([^"]+)"/.exec(toml)?.[1] ?? 'garage';
    // Base compose publishes nothing, so talk to garage from a container on `data` (postgres has bash).
    // In dev mode (3900 published on loopback) the host path is used instead.
    const hostMode = '3900/tcp' in (await publishedPorts('garage'));
    const url = new URL(hostMode ? 'http://127.0.0.1:3900/' : 'http://garage:3900/');
    const get = async (headers: Record<string, string>): Promise<{ status: number; text: string }> => {
      if (hostMode) {
        const r = await fetch(url, { headers });
        return { status: r.status, text: await r.text() };
      }
      const lines = [
        `GET / HTTP/1.0`,
        `Host: ${url.host}`,
        ...Object.entries(headers)
          .filter(([k]) => k !== 'host')
          .map(([k, v]) => `${k}: ${v}`),
      ];
      const raw = await httpFromContainer('postgres', url.hostname, 3900, `${lines.join('\r\n')}\r\n\r\n`);
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(raw)?.[1] ?? 0);
      return { status, text: raw };
    };
    const anon = await get({});
    expect([401, 403], `anonymous ListBuckets returned ${anon.status}: ${anon.text.slice(0, 300)}`).toContain(anon.status);
    const headers = signS3Get({
      url,
      accessKey: env.get('GARAGE_DEFAULT_ACCESS_KEY')!,
      secretKey: env.get('GARAGE_DEFAULT_SECRET_KEY')!,
      region,
    });
    const res = await get(headers);
    expect(res.status, res.text).toBe(200);
    expect(res.text).toContain(`<Name>${env.get('GARAGE_DEFAULT_BUCKET')}</Name>`);
  });

  it('kamailio reports 6.1.5', async () => {
    const res = await exec('kamailio', ['kamailio', '-v']);
    expect(res.code, out(res)).toBe(0);
    expect(out(res)).toMatch(/\b6\.1\.5\b/);
  });

  it('`rtpengine-ctl list totals` works', async () => {
    const res = await exec('rtpengine', ['rtpengine-ctl', '-ip', '127.0.0.1', '-port', '9900', 'list', 'totals']);
    expect(res.code, out(res)).toBe(0);
    expect(res.stdout).toMatch(/total/i);
  });

  it('coturn answers a STUN binding on 3478', async () => {
    // Inside coturn's own network namespace: works in every compose mode.
    const res = await exec('coturn', ['turnutils_stunclient', '-p', '3478', '127.0.0.1']);
    expect(res.code, out(res)).toBe(0);
    expect(out(res)).toMatch(/reflexive addr/i);
    // Spec 20 D2/§4: dev publishes 3478 (TCP+UDP) on 127.0.0.1 only; the base file publishes nothing.
    const pub = await publishedPorts('coturn');
    if (Object.keys(pub).length > 0) {
      for (const k of ['3478/udp', '3478/tcp']) expect(pub[k], `coturn ${k} publish`).toEqual(['127.0.0.1:3478']);
      for (const binds of Object.values(pub))
        for (const b of binds) expect(b, 'coturn publish must bind 127.0.0.1').toMatch(/^127\.0\.0\.1:/);
      expect(await stunBinding('127.0.0.1', 3478, 3000)).toBe(0x0101); // Binding Success Response
    } else {
      await expect(stunBinding('127.0.0.1', 3478, 1500)).rejects.toThrow();
    }
  });

  /**
   * Every data-plane target as concrete addresses. Redis is intentionally on `voice` (10.0.10.40, the
   * positive control), so only its `data` address is a target; `redis` by name resolves to the voice IP.
   */
  async function dataPlaneTargets(): Promise<Array<{ service: string; port: number; addr: string }>> {
    const targets: Array<{ service: string; port: number; addr: string }> = [];
    const add = async (service: string, ports: number[], byName: boolean) => {
      const ips = await containerIpsByNetwork(service);
      for (const port of ports) {
        if (byName) targets.push({ service, port, addr: service });
        for (const [net, ip] of Object.entries(ips))
          if (!(service === 'redis' && net === 'voice')) targets.push({ service, port, addr: ip });
      }
    };
    await add('postgres', [5432], true);
    await add('clickhouse', [8123, 9000], true);
    await add('garage', [3900, 3901], true);
    await add('redis', [6379], false);
    return targets;
  }

  async function publishedDataPlane(): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {};
    for (const s of DATA_PLANE_SERVICES) {
      const p = await publishedPorts(s);
      for (const [port, binds] of Object.entries(p)) out[`${s} ${port}`] = binds;
    }
    return out;
  }

  const isPublished = (pub: Record<string, string[]>, service: string, port: number) => `${service} ${port}/tcp` in pub;

  it('isolation (base compose): kamailio and freeswitch cannot reach postgres:5432, clickhouse:8123, garage:3900, redis(data):6379 or ESL', async (ctx) => {
    const pub = await publishedDataPlane();
    const publishedList = Object.entries(pub).map(([k, v]) => `${k} -> ${v.join(',')}`);
    if (publishedList.length > 0) {
      if (process.env.CI) {
        throw new Error(`CI runs the base compose file only, but data-plane ports are published: ${publishedList.join('; ')}`);
      }
      // Dev mode (compose.dev.yaml loaded). Docker 29 makes published ports reachable from every bridge network,
      // so the full property CANNOT hold here. Record what is exposed and do not report a pass.
      const exposed: string[] = [];
      for (const t of await dataPlaneTargets()) {
        if (!isPublished(pub, t.service, t.port)) continue;
        for (const svc of ['kamailio', 'freeswitch'])
          if (await canConnect(svc, t.addr, t.port)) exposed.push(`${svc} -> ${t.addr}:${t.port}`);
      }
      console.warn(
        `[smoke] DEV-MODE LIMITATION — full data-plane isolation NOT verified. Published: ${publishedList.join('; ')}. ` +
          `Reachable from voice containers because of the publish: ${exposed.join(', ') || '(none observed)'}. ` +
          'Run with COMPOSE_FILE=compose.yaml (as CI does) to verify the full property.',
      );
      ctx.skip();
      return;
    }
    const failures: string[] = [];
    for (const svc of ['kamailio', 'freeswitch']) {
      // Positive control: the probe itself works (redis is reachable on `voice`).
      expect(await canConnect(svc, REDIS_VOICE_IP, 6379), `${svc}: probe control to redis failed`).toBe(true);
      for (const t of await dataPlaneTargets()) if (await canConnect(svc, t.addr, t.port)) failures.push(`${svc} -> ${t.addr}:${t.port}`);
    }
    const esl = await eslProbe('kamailio', FS_VOICE_IP);
    if (!eslDenied(esl)) failures.push(`kamailio -> ESL ${FS_VOICE_IP}:8021 not denied: ${esl.raw}`);
    expect(failures).toEqual([]);
  });

  it('isolation (every mode): unpublished data-plane ports (always clickhouse 9000, garage 3901) are unreachable', async () => {
    const pub = await publishedDataPlane();
    for (const [s, p] of [
      ['clickhouse', 9000],
      ['garage', 3901],
    ] as const) {
      expect(isPublished(pub, s, p), `${s}:${p} must never be published`).toBe(false);
    }
    const failures: string[] = [];
    let checked = 0;
    for (const svc of ['kamailio', 'freeswitch']) {
      expect(await canConnect(svc, REDIS_VOICE_IP, 6379), `${svc}: probe control to redis failed`).toBe(true);
      for (const t of await dataPlaneTargets()) {
        if (isPublished(pub, t.service, t.port)) continue;
        checked++;
        if (await canConnect(svc, t.addr, t.port)) failures.push(`${svc} -> ${t.addr}:${t.port}`);
      }
    }
    expect(checked, 'no unpublished target was probed').toBeGreaterThan(0);
    expect(failures).toEqual([]);
  });

  it('kamailio and garage run as non-root at runtime', async () => {
    for (const svc of ['kamailio', 'garage']) {
      // `docker top` needs a pid column; numeric uid so a name lookup can't hide root.
      const res = await run('docker', ['top', await containerId(svc), '-o', 'pid,uid,comm']);
      expect(res.code, out(res)).toBe(0);
      const rows = res.stdout
        .trim()
        .split(/\r?\n/)
        .slice(1)
        .map((l) => l.trim().split(/\s+/).slice(1)); // -> [uid, comm]
      const main = rows.filter((r) => r[1] === svc);
      expect(main.length, `${svc}: no ${svc} process in docker top:\n${res.stdout}`).toBeGreaterThan(0);
      expect(
        main.filter((r) => r[0] === '0' || r[0] === 'root').map((r) => r.join(' ')),
        `${svc} processes running as root`,
      ).toEqual([]);
    }
  });
});
