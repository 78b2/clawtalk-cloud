// Spec 20 §10.3 Smoke — stack health and config, L4, L2, FreeSWITCH.
// Probe slot for this file (helpers/probe-ips.ts): sprint2Voice (FS ACL check). Nothing here mutates stack state.
import { beforeAll, expect, it } from 'vitest';
import { composePs, containerId, describeWithDocker, ensureStackUp, exec, execSh, rootEnv } from '../helpers/docker.js';
import { PROBE_IPS } from '../helpers/probe-ips.js';
import { EXPECTED_SERVICES, run } from '../helpers/repo.js';
import { FS_VOICE_IP, fsApi, kamcmd, out, probe, waitNoFsChannels } from '../helpers/stack.js';

/** Spec 20 D14 (+§6) module set, as `kamcmd core.modules` names. */
const D14_MODULES = [
  'websocket',
  'tls',
  'auth',
  'auth_ephemeral',
  'rtpengine',
  'ndb_redis',
  'ipops',
  'nathelper',
  'dispatcher',
  'pike',
  'htable',
  'sdpops',
  'xhttp',
  'usrloc',
  'registrar',
  'sanity',
];

function secrets(keys: string[]): Array<[string, string]> {
  const env = rootEnv();
  return keys.map((k) => {
    const v = env.get(k);
    if (!v) throw new Error(`${k} is empty in the repo-root .env (run \`pnpm env:init --add-missing\`)`);
    return [k, v];
  });
}

/** Full argv of every process in a service's container (`docker top`). */
async function processArgs(service: string): Promise<string> {
  const res = await run('docker', ['top', await containerId(service), '-o', 'pid,args']);
  if (res.code !== 0) throw new Error(`docker top ${service}: ${out(res)}`);
  return res.stdout;
}

await describeWithDocker('2 Smoke: stack health and config', () => {
  beforeAll(async () => {
    const up = await ensureStackUp();
    if (up.code !== 0) throw new Error(`stack did not come up: ${out(up)}`);
  });

  it('all 8 services are healthy', async () => {
    const ps = await composePs();
    for (const name of EXPECTED_SERVICES) {
      const e = ps.find((p) => p.Service === name);
      expect(e, `${name} not running`).toBeTruthy();
      expect(e!.Health, `${name} health`).toBe('healthy');
    }
  });

  it('the D14 modules are loaded', async () => {
    const res = await kamcmd(['core.modules']);
    expect(res.code, out(res)).toBe(0);
    const loaded = new Set(
      res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean),
    );
    expect(loaded.size, `unexpected core.modules output:\n${res.stdout}`).toBeGreaterThan(5);
    expect(D14_MODULES.filter((m) => !loaded.has(m))).toEqual([]);
    expect(loaded.has('ipban'), '§14: there is no ipban module').toBe(false);
  });

  it('`kamcmd dispatcher.list` shows fs1 as `AP`', async () => {
    // Probing runs every 10 s (ds_ping_interval); allow a few rounds after a fresh start.
    const deadline = Date.now() + 45_000;
    let last = '';
    for (;;) {
      const res = await kamcmd(['dispatcher.list']);
      last = out(res);
      const m = /URI:\s*sip:10\.0\.10\.11:5060[\s\S]*?FLAGS:\s*(\S+)/.exec(res.stdout);
      if (res.code === 0 && m && m[1] === 'AP') break;
      if (Date.now() > deadline) throw new Error(`fs1 (sip:${FS_VOICE_IP}:5060) is not AP:\n${last}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
    expect(last).toMatch(/fs1/);
  }, 60_000);

  it('no secret appears in the `ps` argv of redis, coturn or kamailio (L4)', async () => {
    const values = secrets(['REDIS_API_PASSWORD', 'REDIS_KAMAILIO_PASSWORD', 'TURN_AUTH_SECRET', 'KAMAILIO_AUTH_SECRET']);
    const leaks: string[] = [];
    for (const [service, main] of [
      ['redis', 'redis-server'],
      ['coturn', 'turnserver'],
      ['kamailio', 'kamailio'],
    ] as const) {
      const args = await processArgs(service);
      expect(args, `${service}: ${main} not in the process list`).toContain(main);
      for (const [k, v] of values) if (args.includes(v)) leaks.push(`${service} argv contains ${k}`);
      for (const flag of ['--requirepass', '--static-auth-secret']) if (args.includes(flag)) leaks.push(`${service} argv has ${flag}`);
    }
    expect(leaks).toEqual([]);
  });

  // Redis is not checked here: redis-server zeroes its own /proc/<pid>/environ (and rewrites its argv) for the
  // process title, so neither shows what it was started with. The static test on infra/redis/entrypoint.sh covers it.
  it('D9: the coturn server process runs without the secret in its environment', async () => {
    const values = secrets(['TURN_AUTH_SECRET']);
    for (const service of ['coturn']) {
      const env = await exec(service, ['cat', '/proc/1/environ']);
      expect(env.code, out(env)).toBe(0);
      const text = env.stdout.split('\0').join('\n');
      expect(text, `${service}: /proc/1/environ unreadable or empty`).toMatch(/PATH=/);
      for (const [k, v] of values) expect(text.includes(v), `${service} PID 1 environment still holds ${k}`).toBe(false);
    }
  });

  it("L2: `fs_cli -x 'global_getvar esl_password'` returns empty", async () => {
    const [[, pw]] = secrets(['FS_ESL_PASSWORD']) as [[string, string]];
    const text = await fsApi('global_getvar esl_password');
    // fs_cli -x prints `-ERR no reply` for ANY empty API reply (same output as an undefined variable).
    expect(text.trim()).toMatch(/^(-ERR no reply)?$/);
    expect(text).not.toContain(pw);
    // The fs_cli conf (D11) lets the healthcheck run without -p.
    const noP = await exec('freeswitch', ['fs_cli', '-x', 'status']);
    expect(noP.code, out(noP)).toBe(0);
    expect(noP.stdout).toMatch(/\bUP\b/);
  });

  it('L2: no secret in the healthcheck argv', async () => {
    const [[, pw]] = secrets(['FS_ESL_PASSWORD']) as [[string, string]];
    const res = await run('docker', ['inspect', '-f', '{{json .Config.Healthcheck.Test}}', await containerId('freeswitch')]);
    expect(res.code, out(res)).toBe(0);
    const test = JSON.parse(res.stdout.trim()) as string[];
    expect(test.join(' ')).not.toMatch(/(^|\s)-p(\s|$)|FS_ESL_PASSWORD/);
    expect(test.join(' ')).not.toContain(pw);
    const args = await processArgs('freeswitch');
    expect(args.includes(pw), 'ESL password in a freeswitch process argv').toBe(false);
  });

  it('L2: fsxml is not world-readable', async () => {
    const find = await run('docker', [
      'exec',
      '-u',
      '0',
      await containerId('freeswitch'),
      'sh',
      '-c',
      "find / -xdev -name 'freeswitch.xml.fsxml' 2>/dev/null; find /run /tmp /dev/shm -name 'freeswitch.xml.fsxml' 2>/dev/null",
    ]);
    const paths = [
      ...new Set(
        find.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean),
      ),
    ];
    expect(paths.length, `no freeswitch.xml.fsxml found:\n${out(find)}`).toBeGreaterThan(0);
    for (const p of paths) {
      // An unprivileged other user must not be able to read it.
      const asNobody = await run('docker', ['exec', '-u', '65534:65534', await containerId('freeswitch'), 'cat', p]);
      expect(asNobody.code, `${p} readable by nobody`).not.toBe(0);
      expect(asNobody.stdout).toBe('');
    }
  });

  it('FS: 9196 is in the dialplan', async () => {
    const xml = await fsApi('xml_locate dialplan context name azidtalk_routing');
    expect(xml).toMatch(/expression="\^9196\$"/);
    expect(xml).toMatch(/expression="\^9197\$"/);
  });

  it('FS: `mod_opus` is loaded', async () => {
    expect((await fsApi('module_exists mod_opus')).trim()).toBe('true');
  });

  it('FS: an INVITE to 9196 from a non-Kamailio `voice` IP is rejected by the ACL', async () => {
    // Baseline: no channel left over from an earlier file's calls, so the after-check is about THIS INVITE.
    await waitNoFsChannels();
    const r = await probe<{ final: number | null; reason?: string }>(PROBE_IPS.sprint2Voice, {
      cmd: 'udp-sip',
      host: FS_VOICE_IP,
      port: 5060,
      method: 'INVITE',
      ruri: `sip:9196@${FS_VOICE_IP}`,
      domain: 'azidtalk.local',
    });
    expect(r.final, JSON.stringify(r)).toBe(403);
    expect(await fsApi('show channels count')).toMatch(/^\s*0 total\./m);
  });
});
