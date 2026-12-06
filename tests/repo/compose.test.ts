// Spec 19 §8 1.2 Compose (U) — static checks of compose.yaml (+ built-image Dockerfiles, coturn config)
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEV_COMPOSE_FILE,
  commandText,
  containerPort,
  readComposeDev,
  readComposeDevText,
  composeBareVarRefs,
  composeVarRefs,
  readCompose,
  readComposeText,
  serviceEnv,
  serviceIpv4,
  serviceNetworks,
  type ComposeService,
} from '../helpers/compose.js';
import { EXPECTED_IMAGES, EXPECTED_SERVICES, SECRET_KEYS, fromRoot, readRepoFile } from '../helpers/repo.js';

const DIGEST_PINNED = /^[^\s@]+:[^\s@]+@sha256:[0-9a-f]{64}$/;

/** Source tags that built images must pin through a Dockerfile `ARG` (spec §3). */
const BUILT_SOURCE_TAGS: Record<string, string[]> = {
  freeswitch: ['1.11.4', '1.13.19', '3.1.1', '2.1.0'], // freeswitch, sofia-sip, spandsp, libks
  rtpengine: ['mr13.5.1.32'],
};

function dockerfileFor(name: string, svc: ComposeService): { file: string; text: string; buildArgs: Record<string, string> } {
  const build = typeof svc.build === 'string' ? { context: svc.build } : (svc.build ?? {});
  const context = build.context ?? '.';
  const file = path.resolve(fromRoot(), context, build.dockerfile ?? 'Dockerfile');
  if (!existsSync(file)) throw new Error(`${name}: Dockerfile not found at ${file}`);
  const buildArgs: Record<string, string> = {};
  if (Array.isArray(build.args)) {
    for (const a of build.args) {
      const eq = a.indexOf('=');
      if (eq > 0) buildArgs[a.slice(0, eq)] = a.slice(eq + 1);
    }
  } else if (build.args) Object.assign(buildArgs, build.args);
  return { file, text: readRepoFile(path.relative(fromRoot(), file)), buildArgs };
}

/** Coturn options from the compose command and infra/coturn/turnserver.conf, normalised to `key=value`. */
function coturnOptions(svc: ComposeService): string[] {
  const opts: string[] = [];
  for (const tok of commandText(svc).split(/\s+/)) {
    if (tok.startsWith('--')) opts.push(tok.slice(2));
    else if (tok === '-n') opts.push('n');
  }
  const conf = fromRoot('infra', 'coturn', 'turnserver.conf');
  if (existsSync(conf)) {
    for (const raw of readRepoFile('infra', 'coturn', 'turnserver.conf').split(/\r?\n/)) {
      const line = raw.trim();
      if (line && !line.startsWith('#')) opts.push(line.replace(/\s*=\s*/, '='));
    }
  }
  return opts;
}

describe('1.2 Compose (compose.yaml)', () => {
  it('compose.yaml defines the 8 Sprint 1 services', () => {
    const { services } = readCompose();
    for (const name of EXPECTED_SERVICES) expect(Object.keys(services), `missing service ${name}`).toContain(name);
  });

  it('every image is pinned by tag plus sha256. Built images pin their source tag via `ARG`.', () => {
    const { services } = readCompose();
    const problems: string[] = [];
    for (const [name, svc] of Object.entries(services)) {
      const expected = (EXPECTED_IMAGES as Record<string, string>)[name];
      if (svc.build) {
        // Built image: tag must be the spec tag; base images digest-pinned; source tags pinned by ARG.
        if (expected && svc.image !== expected) problems.push(`${name}: image should be "${expected}", got "${svc.image}"`);
        const { text, buildArgs } = dockerfileFor(name, svc);
        const argDefaults = new Map<string, string>();
        for (const m of text.matchAll(/^\s*ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(\S+))?/gm)) {
          argDefaults.set(m[1]!, (m[2] ?? '').replace(/^["']|["']$/g, ''));
        }
        for (const [k, v] of Object.entries(buildArgs)) if (argDefaults.has(k)) argDefaults.set(k, v);
        const stages = new Set<string>();
        for (const m of text.matchAll(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/gim)) {
          let ref = m[1]!;
          ref = ref.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_, v: string) => argDefaults.get(v) ?? `<unset ${v}>`);
          if (m[2]) stages.add(m[2].toLowerCase());
          if (stages.has(ref.toLowerCase()) || ref === 'scratch') continue;
          if (!DIGEST_PINNED.test(ref)) problems.push(`${name}: Dockerfile base "${ref}" is not pinned by tag@sha256`);
        }
        const argValues = [...argDefaults.values()];
        for (const tag of BUILT_SOURCE_TAGS[name] ?? []) {
          if (!argValues.some((v) => v === tag || v === `v${tag}`)) {
            problems.push(`${name}: no Dockerfile ARG pins source tag ${tag}`);
          }
        }
      } else {
        if (!svc.image || !DIGEST_PINNED.test(svc.image)) problems.push(`${name}: image "${svc.image}" is not tag@sha256`);
        if (expected && svc.image && !svc.image.startsWith(`${expected}@sha256:`)) {
          problems.push(`${name}: image should be "${expected}@sha256:…", got "${svc.image}"`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('every published port binds `127.0.0.1` (across `compose.yaml` and `compose.dev.yaml`)', () => {
    const files: Array<[string, Record<string, ComposeService>]> = [
      ['compose.yaml', readCompose().services],
      [DEV_COMPOSE_FILE, readComposeDev().services ?? {}],
    ];
    const bad: string[] = [];
    for (const [file, services] of files) {
      for (const [name, svc] of Object.entries(services)) {
        for (const p of svc.ports ?? []) {
          if (typeof p === 'object') {
            if (p.host_ip !== '127.0.0.1') bad.push(`${file} ${name}: ${JSON.stringify(p)}`);
          } else if (!String(p).startsWith('127.0.0.1:')) bad.push(`${file} ${name}: ${p}`);
        }
      }
      // rtpengine is never published (spec 20 D2). The base file publishes nothing at all; the exact dev set for
      // kamailio and coturn is checked in sprint2-compose.test.ts.
      expect(services['rtpengine']?.ports ?? [], `${file} rtpengine`).toEqual([]);
      if (file === 'compose.yaml')
        for (const name of ['kamailio', 'coturn']) expect(services[name]?.ports ?? [], `${file} ${name}`).toEqual([]);
    }
    expect(bad).toEqual([]);
    // Dev publishes Postgres on loopback for host development (integration tests, prisma).
    expect(readComposeDev().services?.['postgres']?.ports?.map(String)).toContain('127.0.0.1:${POSTGRES_HOST_PORT:-5432}:5432');
  });

  it('base `compose.yaml` publishes no ports for postgres, redis, clickhouse, garage or freeswitch', () => {
    // Docker 29 makes any host-published port reachable from every other bridge network, so the
    // prod-like base file must publish nothing on the data plane or isolation is void.
    const { services } = readCompose();
    const published: string[] = [];
    for (const name of ['postgres', 'redis', 'clickhouse', 'garage', 'freeswitch']) {
      for (const p of services[name]?.ports ?? []) published.push(`${name}: ${typeof p === 'object' ? JSON.stringify(p) : p}`);
      if (services[name]?.network_mode) published.push(`${name}: network_mode ${services[name]!.network_mode}`);
    }
    expect(published).toEqual([]);
    // No service in the base file publishes anything at all.
    const any = Object.entries(services)
      .filter(([, s]) => (s.ports ?? []).length > 0)
      .map(([n]) => n);
    expect(any).toEqual([]);
  });

  it('`compose.dev.yaml` only adds loopback `ports:` (plus kamailio `-A DEV_NAT_EXEMPT` and freeswitch dev ESL ACL volume; no networks, privileged, network_mode or new services)', () => {
    const dev = readComposeDev();
    const base = readCompose();
    expect(
      Object.keys(dev).filter((k) => k !== 'services'),
      'top-level keys other than `services`',
    ).toEqual([]);
    const services = dev.services ?? {};
    expect(Object.keys(services).length, 'compose.dev.yaml defines no services').toBeGreaterThan(0);
    const bad: string[] = [];
    for (const [name, svc] of Object.entries(services)) {
      if (!base.services[name]) bad.push(`${name}: not a service in compose.yaml`);
      // Spec 20 §4/D4: kamailio `command: ['-A', 'DEV_NAT_EXEMPT']`.
      // Spec 21 §9 L-j: freeswitch `volumes` mounts only the dev ESL ACL file over the base empty include.
      const extra = Object.keys(svc ?? {}).filter(
        (k) => k !== 'ports' && !(name === 'kamailio' && k === 'command') && !(name === 'freeswitch' && k === 'volumes'),
      );
      if (extra.length) bad.push(`${name}: sets ${extra.join(', ')} (only \`ports\` allowed)`);
      if (name === 'kamailio' && svc?.command !== undefined) {
        expect(svc.command, 'kamailio dev command').toEqual(['-A', 'DEV_NAT_EXEMPT']);
      }
      if (name === 'freeswitch' && svc?.volumes !== undefined) {
        expect(svc.volumes, 'freeswitch dev volumes').toEqual([
          './infra/freeswitch/dev/esl-acl-dev.xml:/etc/freeswitch/autoload_configs/esl_acl.d/dev.xml:ro',
        ]);
      }
    }
    expect(bad).toEqual([]);
    // Belt and braces on the raw text (YAML tags such as !override could otherwise hide keys).
    const text = readComposeDevText();
    expect(text).not.toMatch(/^\s*(privileged|network_mode|networks|cap_add|security_opt|user|devices|pid|ipc)\s*:/m);
    const volLines = [...text.matchAll(/^\s*volumes\s*:/gm)];
    expect(volLines.length).toBeLessThanOrEqual(1);
    // The never-published internal ports stay unpublished in dev too.
    const never: Array<[string, number]> = [
      ['clickhouse', 9000],
      ['garage', 3901],
    ];
    for (const [name, port] of never) {
      const ports = (services[name]?.ports ?? []).map(containerPort);
      expect(ports, `${name}:${port} must never be published`).not.toContain(port);
    }
  });

  it('every service sets `security_opt: no-new-privileges:true`', () => {
    const { services } = readCompose();
    const missing = Object.entries(services)
      .filter(([, s]) => {
        const opts = Array.isArray(s['security_opt']) ? (s['security_opt'] as unknown[]).map(String) : [];
        return !opts.some((o) => /^no-new-privileges(?:[:=]true)?$/.test(o.trim()));
      })
      .map(([n]) => n);
    expect(missing).toEqual([]);
  });

  it('kamailio and garage run as non-root', () => {
    // Garage is FROM scratch and cannot drop privileges itself, so it needs `user:`. Kamailio may instead
    // start with `-u <user> -g <group>` (it drops root after binding), but `user:` is preferred.
    const { services } = readCompose();
    const isRoot = (u: string) => /^(root|0)(:.*)?$/.test(u.trim());
    const problems: string[] = [];
    for (const name of ['kamailio', 'garage']) {
      const svc = services[name]!;
      const user = svc['user'] === undefined ? undefined : String(svc['user']);
      if (user !== undefined) {
        if (isRoot(user) || user.trim() === '') problems.push(`${name}: user "${user}" is root`);
        continue;
      }
      const cmd = commandText(svc);
      const m = /(?:^|\s)(?:-u|--user)[\s=]+(\S+)/.exec(cmd);
      if (name === 'kamailio' && m && !isRoot(m[1]!)) continue;
      problems.push(`${name}: no non-root \`user:\`${name === 'kamailio' ? ' or `-u <user>` in command' : ''}`);
    }
    expect(problems).toEqual([]);
  });

  it('every service has a healthcheck (exceptions must be justified)', () => {
    // An exception is a service-level `x-no-healthcheck-reason: "<why>"` (>= 20 chars).
    const { services } = readCompose();
    const missing: string[] = [];
    for (const [name, svc] of Object.entries(services)) {
      const reason = svc['x-no-healthcheck-reason'];
      const justified = typeof reason === 'string' && reason.trim().length >= 20;
      const hc = svc.healthcheck;
      const has = !!hc && hc.disable !== true && !!hc.test && String(hc.test) !== 'NONE';
      if (!has && !justified) missing.push(name);
    }
    expect(missing).toEqual([]);
  });

  it('no `network_mode: host` and no `privileged`', () => {
    const { services } = readCompose();
    const bad = Object.entries(services)
      .filter(([, s]) => s.network_mode === 'host' || s.privileged === true || String(s.privileged) === 'true')
      .map(([n]) => n);
    expect(bad).toEqual([]);
    expect(readComposeText()).not.toMatch(/network_mode:\s*["']?host/);
  });

  it('postgres, clickhouse and garage only on `data`; freeswitch only on `voice`; coturn only on `edge`', () => {
    const { services } = readCompose();
    for (const name of ['postgres', 'clickhouse', 'garage']) {
      expect(serviceNetworks(services[name]!), name).toEqual(['data']);
    }
    expect(serviceNetworks(services['freeswitch']!)).toEqual(['voice']);
    expect(serviceNetworks(services['coturn']!)).toEqual(['edge']);
    // Kamailio has no route to Postgres either (spec §4).
    expect(serviceNetworks(services['kamailio']!)).not.toContain('data');
  });

  it('networks use the §4 subnets and static addresses, and none is `internal: true`', () => {
    const { services, networks } = readCompose();
    const subnets: Record<string, string> = { edge: '10.0.20.0/24', voice: '10.0.10.0/24', data: '10.0.30.0/24' };
    for (const [net, subnet] of Object.entries(subnets)) {
      const def = networks?.[net];
      expect(def, `network ${net} missing`).toBeTruthy();
      expect(def?.internal ?? false, `${net} must not be internal`).toBe(false);
      expect(def?.ipam?.config?.map((c) => c.subnet)).toContain(subnet);
    }
    const ips: Array<[string, string, string]> = [
      ['kamailio', 'edge', '10.0.20.10'],
      ['rtpengine', 'edge', '10.0.20.20'],
      ['coturn', 'edge', '10.0.20.30'],
      ['kamailio', 'voice', '10.0.10.10'],
      ['freeswitch', 'voice', '10.0.10.11'],
      ['rtpengine', 'voice', '10.0.10.20'],
      ['redis', 'voice', '10.0.10.40'],
    ];
    for (const [svc, net, ip] of ips) expect(serviceIpv4(services[svc]!, net), `${svc}@${net}`).toBe(ip);
  });

  it('secrets only as `${VAR:?…}`, with no literal secrets', () => {
    const text = readComposeText();
    const bad: string[] = [];
    for (const ref of composeVarRefs(text)) {
      if ((SECRET_KEYS as readonly string[]).includes(ref.name) && !ref.modifier.startsWith(':?')) {
        bad.push(`${ref.raw} must be \${${ref.name}:?…}`);
      }
    }
    for (const name of composeBareVarRefs(text)) {
      if ((SECRET_KEYS as readonly string[]).includes(name)) bad.push(`bare $${name} must be \${${name}:?…}`);
    }
    // Secret-looking env entries must be a required-variable reference, never a literal.
    const { services } = readCompose();
    const secretKey = /(PASSWORD|SECRET|_KEY$|TOKEN|_AUTH$)/;
    for (const [name, svc] of Object.entries(services)) {
      for (const [k, v] of serviceEnv(svc)) {
        // Spec 20 §14: the rotation slot falls back to the current secret, which itself must be required.
        if (k === 'KAMAILIO_AUTH_SECRET_PREV') {
          if (!/^\$\{KAMAILIO_AUTH_SECRET_PREV:-\$\{KAMAILIO_AUTH_SECRET(:\?[^}]*)?\}\}$/.test(v))
            bad.push(`${name}.environment.${k}=${v}`);
          continue;
        }
        if (secretKey.test(k) && !/^\$\{[A-Za-z_][A-Za-z0-9_]*:\?[^}]*\}$/.test(v)) bad.push(`${name}.environment.${k}=${v}`);
      }
    }
    // Known vendor defaults must never appear.
    for (const literal of ['ClueCon', 'minioadmin', 'changeme']) {
      if (text.includes(literal)) bad.push(`literal default secret "${literal}"`);
    }
    expect(bad).toEqual([]);
    // The ones the stack can't start without are referenced at all.
    for (const k of [
      'POSTGRES_PASSWORD',
      'REDIS_API_PASSWORD',
      'REDIS_KAMAILIO_PASSWORD',
      'KAMAILIO_AUTH_SECRET',
      'CLICKHOUSE_PASSWORD',
      'FS_ESL_PASSWORD',
      'TURN_AUTH_SECRET',
      'GARAGE_RPC_SECRET',
    ]) {
      expect(text, k).toContain(`\${${k}:?`);
    }
  });

  it('coturn denies the private ranges and allows only `10.0.20.20`', () => {
    const { services } = readCompose();
    const opts = coturnOptions(services['coturn']!);
    const denied = opts.filter((o) => o.startsWith('denied-peer-ip=')).map((o) => o.split('=')[1]!);
    const allowed = opts.filter((o) => o.startsWith('allowed-peer-ip=')).map((o) => o.split('=')[1]!);
    // CIDR or coturn's `first-last` range syntax are both accepted.
    const ranges: Array<[string, string[]]> = [
      ['10/8', ['10.0.0.0/8', '10.0.0.0-10.255.255.255']],
      ['172.16/12', ['172.16.0.0/12', '172.16.0.0-172.31.255.255']],
      ['192.168/16', ['192.168.0.0/16', '192.168.0.0-192.168.255.255']],
      ['127/8', ['127.0.0.0/8', '127.0.0.0-127.255.255.255']],
      ['169.254/16', ['169.254.0.0/16', '169.254.0.0-169.254.255.255']],
      ['::1', ['::1', '::1/128', '::1-::1']],
      // L5
      ['0/8', ['0.0.0.0/8', '0.0.0.0-0.255.255.255']],
      ['100.64/10 (CGNAT)', ['100.64.0.0/10', '100.64.0.0-100.127.255.255']],
      ['192.0.0/24', ['192.0.0.0/24', '192.0.0.0-192.0.0.255']],
      ['198.18/15', ['198.18.0.0/15', '198.18.0.0-198.19.255.255']],
      ['fc00::/7 (ULA)', ['fc00::/7', 'fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff']],
      ['fe80::/10 (link-local)', ['fe80::/10', 'fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff']],
    ];
    for (const [label, forms] of ranges) {
      expect(
        denied.some((d) => forms.includes(d)),
        `denied-peer-ip missing ${label}; have ${denied.join(', ')}`,
      ).toBe(true);
    }
    expect(allowed).toEqual(['10.0.20.20']);
  });

  // Superseded in Sprint 2 (spec 20 §4): TLS on 443 is on, and the secret moved out of argv into the entrypoint's
  // tmpfs file. TLS/secret specifics live in sprint2-compose.test.ts.
  it('coturn runs with `use-auth-secret` and without CLI or multicast peers (no extra DTLS listener ports)', () => {
    const { services } = readCompose();
    const opts = coturnOptions(services['coturn']!);
    for (const flag of ['use-auth-secret', 'no-cli', 'fingerprint', 'no-multicast-peers']) {
      expect(opts, flag).toContain(flag);
    }
    const dtlsPorts = opts.filter((o) => /^(dtls-listening-port|alt-dtls-listening-port)\b/.test(o));
    expect(dtlsPorts, 'explicit DTLS listener ports').toEqual([]);
    expect(opts.some((o) => /^listening-port=3478$/.test(o))).toBe(true);
  });
});
