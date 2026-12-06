// Spec 20 §10.1 Repo and compose (U) — compose files, entrypoint scripts, published ports, FS/coturn config.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEV_COMPOSE_FILE,
  commandText,
  composeBareVarRefs,
  composeVarRefs,
  containerPort,
  entrypointText,
  healthcheckText,
  readCompose,
  readComposeDev,
  readComposeDevText,
  readComposeText,
  serviceEnv,
  volumeStrings,
  type ComposeService,
} from '../helpers/compose.js';
import { SECRET_KEYS, fromRoot, readRepoFile, repoFileExists } from '../helpers/repo.js';

const SECRET_NAME = /(PASSWORD|SECRET|_KEY$|TOKEN|_AUTH$)/;
const isSecretVar = (name: string) => (SECRET_KEYS as readonly string[]).includes(name) || SECRET_NAME.test(name);

/** The entrypoint contract of spec 20 §4: [service, compose entrypoint, repo script, in-container path]. */
const ENTRYPOINTS: Array<[string, string[], string, string]> = [
  ['redis', ['/bin/sh', '/usr/local/bin/azid-redis-entrypoint.sh'], 'infra/redis/entrypoint.sh', '/usr/local/bin/azid-redis-entrypoint.sh'],
  ['kamailio', ['/bin/sh', '/etc/kamailio/entrypoint.sh'], 'infra/kamailio/entrypoint.sh', '/etc/kamailio/entrypoint.sh'],
  ['coturn', ['/bin/sh', '/etc/coturn/entrypoint.sh'], 'infra/coturn/entrypoint.sh', '/etc/coturn/entrypoint.sh'],
];

function bothFiles(): Array<[string, Record<string, ComposeService>]> {
  return [
    ['compose.yaml', readCompose().services],
    [DEV_COMPOSE_FILE, readComposeDev().services ?? {}],
  ];
}

/** Normalised short-syntax publish strings of a service in compose.dev.yaml. */
function devPorts(name: string): string[] {
  const svc = readComposeDev().services?.[name];
  return (svc?.ports ?? []).map((p) =>
    typeof p === 'object'
      ? `${p.host_ip}:${p.published}:${p.target}`
      : String(p)
          .trim()
          .replace(/^['"]|['"]$/g, ''),
  );
}

/** coturn options from infra/coturn/turnserver.conf as `key[=value]` strings. */
function turnConf(): string[] {
  return readRepoFile('infra', 'coturn', 'turnserver.conf')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.replace(/\s*=\s*/, '='));
}

describe('2 Compose and secrets (L4)', () => {
  it('no literal secret in compose', () => {
    const bad: string[] = [];
    for (const [file, text] of [
      ['compose.yaml', readComposeText()],
      [DEV_COMPOSE_FILE, readComposeDevText()],
    ] as const) {
      for (const ref of composeVarRefs(text)) {
        if ((SECRET_KEYS as readonly string[]).includes(ref.name) && !ref.modifier.startsWith(':?')) bad.push(`${file}: ${ref.raw}`);
      }
      for (const name of composeBareVarRefs(text))
        if ((SECRET_KEYS as readonly string[]).includes(name)) bad.push(`${file}: bare $${name}`);
      // Long hex/base64 blobs are generated secrets pasted in by mistake (digests are the only allowed ones).
      for (const m of text.matchAll(/(?<![@:A-Za-z0-9])[0-9a-f]{32,}(?![0-9a-f])/gi)) {
        const before = text.slice(Math.max(0, m.index! - 7), m.index!);
        if (!before.endsWith('sha256:')) bad.push(`${file}: literal hex blob ${m[0].slice(0, 8)}…`);
      }
      for (const literal of ['ClueCon', 'minioadmin', 'changeme']) if (text.includes(literal)) bad.push(`${file}: "${literal}"`);
    }
    // The Kamailio Redis DSN carries the read-only password only as a required reference.
    const kam = readCompose().services['kamailio']!;
    const dsn = serviceEnv(kam).find(([k]) => k === 'KAMAILIO_REDIS_SERVER')?.[1];
    expect(dsn, 'kamailio KAMAILIO_REDIS_SERVER').toBeDefined();
    expect(dsn).toMatch(/^name=revoke;addr=10\.0\.10\.40;port=6379;pass=\$\{REDIS_KAMAILIO_PASSWORD:\?[^}]*\}$/);
    // REDIS_PASSWORD is gone (spec 20 §4/§5).
    expect(readComposeText()).not.toMatch(/\bREDIS_PASSWORD\b/);
    expect(readComposeDevText()).not.toMatch(/\bREDIS_PASSWORD\b/);
    expect(bad).toEqual([]);
  });

  it('no secret in any `command:` or `entrypoint:` (L4); `--requirepass` and `--static-auth-secret` are absent', () => {
    const bad: string[] = [];
    for (const [file, services] of bothFiles()) {
      for (const [name, svc] of Object.entries(services)) {
        for (const [field, text] of [
          ['command', commandText(svc)],
          ['entrypoint', entrypointText(svc)],
        ] as const) {
          for (const ref of composeVarRefs(text)) if (isSecretVar(ref.name)) bad.push(`${file} ${name}.${field}: ${ref.raw}`);
          for (const v of composeBareVarRefs(text)) if (isSecretVar(v)) bad.push(`${file} ${name}.${field}: $${v}`);
          for (const flag of ['--requirepass', '--static-auth-secret', 'static-auth-secret', 'requirepass']) {
            if (text.includes(flag)) bad.push(`${file} ${name}.${field}: ${flag}`);
          }
        }
      }
    }
    expect(readComposeText()).not.toContain('--requirepass');
    expect(readComposeText()).not.toContain('--static-auth-secret');
    expect(bad).toEqual([]);
  });

  it('redis, kamailio and coturn use entrypoint scripts. The scripts use LF line endings and `set -eu`.', () => {
    const { services } = readCompose();
    for (const [name, entrypoint, script, mountPath] of ENTRYPOINTS) {
      const svc = services[name]!;
      expect(svc['entrypoint'], `${name} entrypoint`).toEqual(entrypoint);
      expect(repoFileExists(...script.split('/')), `${script} missing`).toBe(true);
      const mounted = volumeStrings(svc).some((v) => {
        const [src, target, mode] = v.split(':');
        return src!.replace(/^\.\//, '') === script && target === mountPath && mode === 'ro';
      });
      expect(mounted, `${name}: ./${script} must be mounted at ${mountPath}:ro (have ${volumeStrings(svc).join(', ')})`).toBe(true);
      const raw = readFileSync(fromRoot(...script.split('/')), 'latin1');
      expect(raw.includes('\r'), `${script} has CRLF line endings`).toBe(false);
      expect(raw, `${script}: no \`set -eu\``).toMatch(/^\s*set\s+-(?=[a-z]*e)(?=[a-z]*u)[a-z]+\b/m);
      expect(raw, `${script}: must end by exec'ing the server`).toMatch(/^\s*exec\s+/m);
    }
  });

  it('redis entrypoint writes the D8 ACL (`#sha256` hashes on tmpfs), unsets both passwords, then execs redis-server', () => {
    const svc = readCompose().services['redis']!;
    const env = Object.fromEntries(serviceEnv(svc));
    expect(env['REDIS_API_PASSWORD']).toMatch(/^\$\{REDIS_API_PASSWORD:\?/);
    expect(env['REDIS_KAMAILIO_PASSWORD']).toMatch(/^\$\{REDIS_KAMAILIO_PASSWORD:\?/);
    const tmpfs = ([] as string[]).concat((svc['tmpfs'] as string | string[] | undefined) ?? []);
    expect(
      tmpfs.some((t) => /^\/run\/azid:.*mode=0?700/.test(t)),
      `redis tmpfs ${JSON.stringify(tmpfs)}`,
    ).toBe(true);
    expect(healthcheckText(svc)).toMatch(/--user azid_api/);
    expect(healthcheckText(svc)).toMatch(/REDISCLI_AUTH="?\$\$?\{?REDIS_API_PASSWORD/);
    const sh = readRepoFile('infra', 'redis', 'entrypoint.sh');
    // Spec 21 D3: Kamailio default user switches from +exists to +get for F5 cutoff comparison.
    expect(sh).toMatch(/user default on #\S+ resetkeys ~revoked:\* resetchannels -@all \+get \+ping/);
    expect(sh).toMatch(/user azid_api on #\S+ ~\* &\* \+@all -@dangerous/);
    expect(sh).toMatch(/sha256/);
    expect(sh).toContain('/run/azid/users.acl');
    expect(sh).toMatch(/unset\s+[^\n]*REDIS_API_PASSWORD/);
    expect(sh).toMatch(/unset\s+[^\n]*REDIS_KAMAILIO_PASSWORD/);
    expect(sh).toMatch(/exec\s+redis-server\s+--aclfile\s+\/run\/azid\/users\.acl\s+--appendonly\s+yes/);
    // The cleartext passwords never reach the ACL file.
    expect(sh).not.toMatch(/>\s*\$\{?REDIS_(API|KAMAILIO)_PASSWORD/);
  });

  it('coturn entrypoint writes `static-auth-secret` to a 0600 tmpfs file, unsets the env and execs `turnserver -c`', () => {
    const svc = readCompose().services['coturn']!;
    const env = Object.fromEntries(serviceEnv(svc));
    expect(env['TURN_AUTH_SECRET']).toMatch(/^\$\{TURN_AUTH_SECRET:\?/);
    expect(env['TURN_REALM']).toMatch(/^\$\{TURN_REALM/);
    const tmpfs = ([] as string[]).concat((svc['tmpfs'] as string | string[] | undefined) ?? []);
    expect(
      tmpfs.some((t) => t.startsWith('/run/azid')),
      `coturn tmpfs ${JSON.stringify(tmpfs)}`,
    ).toBe(true);
    const sh = readRepoFile('infra', 'coturn', 'entrypoint.sh');
    expect(sh).toMatch(/static-auth-secret=/);
    expect(sh).toMatch(/\/run\/azid\//);
    expect(sh).toMatch(/umask\s+0?077|chmod\s+0?600/);
    expect(sh).toMatch(/unset\s+[^\n]*TURN_AUTH_SECRET/);
    expect(sh).toMatch(/exec\s+turnserver\s+-c\s+\S+/);
    expect(sh).not.toMatch(/--static-auth-secret/);
  });

  it('kamailio entrypoint execs `kamailio -DD -E -f /etc/kamailio/kamailio.cfg "$@"`; env and `:ro` mounts per §4', () => {
    const svc = readCompose().services['kamailio']!;
    const sh = readRepoFile('infra', 'kamailio', 'entrypoint.sh');
    expect(sh).toMatch(/exec\s+kamailio\s+-DD\s+-E\s+-f\s+\/etc\/kamailio\/kamailio\.cfg\s+"\$@"/);
    expect(sh, 'the dev define must come from compose.dev.yaml, never the script').not.toContain('DEV_NAT_EXEMPT');
    const env = Object.fromEntries(serviceEnv(svc));
    expect(env['KAMAILIO_AUTH_SECRET']).toMatch(/^\$\{KAMAILIO_AUTH_SECRET:\?/);
    expect(env['KAMAILIO_AUTH_SECRET_PREV']).toMatch(/^\$\{KAMAILIO_AUTH_SECRET_PREV:-\$\{KAMAILIO_AUTH_SECRET(:\?[^}]*)?\}\}$/);
    expect(env['KAMAILIO_SIP_DOMAIN']).toBe('azidtalk.local');
    expect(env['KAMAILIO_WS_ORIGIN']).toMatch(/^\$\{WEB_ORIGIN(:\?[^}]*)?\}$/);
    const vols = volumeStrings(svc);
    for (const [src, target] of [
      ['./infra/kamailio/kamailio.cfg', '/etc/kamailio/kamailio.cfg'],
      ['./infra/kamailio/routes', '/etc/kamailio/routes'],
      ['./infra/kamailio/tls.cfg', '/etc/kamailio/tls.cfg'],
      ['./infra/kamailio/dispatcher.list', '/etc/kamailio/dispatcher.list'],
      ['./infra/certs/dev', '/etc/kamailio/certs'],
    ]) {
      expect(vols, `${src} -> ${target}:ro`).toContain(`${src}:${target}:ro`);
    }
  });
});

describe('2 Published ports', () => {
  it('`compose.dev.yaml` publishes exactly the §4 set, all on `127.0.0.1`. Nothing in 30000–30100.', () => {
    const expected: Record<string, string[]> = {
      // Sprint 1 publishes, unchanged.
      postgres: ['127.0.0.1:${POSTGRES_HOST_PORT:-5432}:5432'],
      clickhouse: ['127.0.0.1:8123:8123'],
      garage: ['127.0.0.1:3900:3900'],
      // Spec 20 §4.
      redis: ['127.0.0.1:6379:6379'],
      kamailio: ['127.0.0.1:7443:7443/tcp'],
      coturn: ['127.0.0.1:3478:3478/tcp', '127.0.0.1:3478:3478/udp', '127.0.0.1:5349:443/tcp'],
      freeswitch: ['127.0.0.1:8021:8021'],
    };
    const services = readComposeDev().services ?? {};
    const actual: Record<string, string[]> = {};
    for (const name of Object.keys(services)) {
      const p = devPorts(name);
      if (p.length) actual[name] = [...p].sort();
    }
    const want = Object.fromEntries(Object.entries(expected).map(([k, v]) => [k, [...v].sort()]));
    expect(actual).toEqual(want);
    const inRtpRange: string[] = [];
    for (const [name, ports] of Object.entries(actual)) {
      for (const p of ports) {
        const nums = p
          .replace(/\$\{[^}]*\}/g, '')
          .split(/[:/-]/)
          .map(Number)
          .filter((n) => Number.isFinite(n) && n > 0);
        if (nums.some((n) => n >= 30000 && n <= 30100)) inRtpRange.push(`${name}: ${p}`);
      }
    }
    expect(inRtpRange).toEqual([]);
    expect(services['rtpengine']?.ports ?? []).toEqual([]);
    // Every container port of the overlay is one of the above (long syntax can't sneak extras in).
    for (const [name, svc] of Object.entries(services)) for (const p of svc.ports ?? []) expect(containerPort(p), name).toBeDefined();
  });

  it('`-A DEV_NAT_EXEMPT` appears only in `compose.dev.yaml`', () => {
    const dev = readComposeDev().services?.['kamailio'];
    expect(dev?.command, 'compose.dev.yaml kamailio.command').toEqual(['-A', 'DEV_NAT_EXEMPT']);
    const elsewhere = [
      'compose.yaml',
      'infra/kamailio/entrypoint.sh',
      'infra/kamailio/kamailio.cfg',
      'infra/kamailio/tls.cfg',
      ...(repoFileExists('infra', 'kamailio', 'Dockerfile') ? ['infra/kamailio/Dockerfile'] : []),
      '.env.example',
    ];
    const hits: string[] = [];
    for (const f of elsewhere) {
      if (!repoFileExists(...f.split('/'))) continue;
      const text = readRepoFile(...f.split('/'));
      if (/-A\s*["']?DEV_NAT_EXEMPT/.test(text)) hits.push(`${f}: -A DEV_NAT_EXEMPT`);
      // The cfg may only TEST the define (#!ifdef); defining it would turn the exemption on in the base file.
      if (/^\s*#!(define|defenv|defenvs|substdef)\s+DEV_NAT_EXEMPT\b/m.test(text)) hits.push(`${f}: defines DEV_NAT_EXEMPT`);
    }
    expect(hits).toEqual([]);
  });

  it('`compose.yaml` contains no `DEV_NAT_EXEMPT` and no `ports:`', () => {
    const text = readComposeText();
    expect(text).not.toContain('DEV_NAT_EXEMPT');
    expect(text).not.toMatch(/^\s*ports\s*:/m);
  });
});

describe('2 FreeSWITCH and coturn', () => {
  it('the freeswitch healthcheck has no `-p`', () => {
    const hc = healthcheckText(readCompose().services['freeswitch']!);
    expect(hc).toMatch(/fs_cli\s+-x\s+'?"?status/);
    expect(hc).toMatch(/grep -q UP/);
    expect(hc).not.toMatch(/(^|\s)-p(\s|$|=)|--password/);
    expect(hc).not.toMatch(/FS_ESL_PASSWORD/);
  });

  // coturn 4.19.2 does not know `no-tlsv1`/`no-tlsv1_1` ("Bad configuration format", ignored): TLS 1.2 is already
  // its minimum. What must never appear are the options that LOWER the minimum. Runtime rejection of TLS 1.0/1.1 on
  // coturn 443 is asserted in turn.smoke.test.ts.
  it('coturn has `tls-listening-port=443` and nothing that re-enables TLS 1.0/1.1. Every denied range is kept, and `allowed-peer-ip=10.0.20.20` is the only allowed peer.', () => {
    const opts = turnConf();
    for (const o of ['tls-listening-port=443', 'min-port=49160', 'max-port=49200', 'listening-port=3478']) {
      expect(opts, o).toContain(o);
    }
    const lowering = opts.filter((o) => /^(tlsv1|tlsv1_1)(=.*)?$/.test(o));
    expect(lowering, 'options that would lower the TLS minimum below 1.2').toEqual([]);
    expect(opts).toContain('cert=/etc/coturn/certs/dev.crt');
    expect(opts).toContain('pkey=/etc/coturn/certs/dev.key');
    expect(opts, '`no-tls` must be dropped').not.toContain('no-tls');
    expect(
      opts.filter((o) => o.startsWith('static-auth-secret')),
      'secret belongs in the tmpfs file only',
    ).toEqual([]);
    const denied = opts.filter((o) => o.startsWith('denied-peer-ip=')).map((o) => o.split('=')[1]!);
    for (const range of [
      ['10.0.0.0/8', '10.0.0.0-10.255.255.255'],
      ['172.16.0.0/12', '172.16.0.0-172.31.255.255'],
      ['192.168.0.0/16', '192.168.0.0-192.168.255.255'],
      ['127.0.0.0/8', '127.0.0.0-127.255.255.255'],
      ['169.254.0.0/16', '169.254.0.0-169.254.255.255'],
      ['0.0.0.0/8', '0.0.0.0-0.255.255.255'],
      ['100.64.0.0/10', '100.64.0.0-100.127.255.255'],
      ['192.0.0.0/24', '192.0.0.0-192.0.0.255'],
      ['198.18.0.0/15', '198.18.0.0-198.19.255.255'],
      ['fc00::/7', 'fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
      ['fe80::/10', 'fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
      ['::1', '::1/128', '::1-::1'],
    ]) {
      expect(
        denied.some((d) => range.includes(d)),
        `denied-peer-ip missing ${range[0]}`,
      ).toBe(true);
    }
    expect(opts.filter((o) => o.startsWith('allowed-peer-ip=')).map((o) => o.split('=')[1])).toEqual(['10.0.20.20']);
    // The cert is mounted read-only from infra/certs/dev.
    const vols = volumeStrings(readCompose().services['coturn']!);
    expect(
      vols.some((v) => /^\.\/infra\/certs\/dev(\/dev\.(crt|key))?:\/etc\/coturn\/certs(\/dev\.(crt|key))?:ro$/.test(v)),
      vols.join(', '),
    ).toBe(true);
  });
});
