// Sprint 12 (production readiness, part 1): static and unit checks for compose.prod.yaml, infra/prod, the Dockerfiles,
// the CI extension, the backup and restore scripts, scripts/prod-check.mjs and vault note 35. No Docker needed.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { checkProdEnv, parseEnvText, REQUIRED_PROD_KEYS } from '../../scripts/prod-check.mjs';
import { backupFileName, DUMP_PATTERN, pruneCandidates } from '../../scripts/backup-postgres.mjs';
import { assertRestoreTarget } from '../../scripts/restore-postgres.mjs';
import { fromRoot, readRepoFile, readRepoYaml, repoFileExists } from '../helpers/repo.js';

interface Svc {
  image?: string;
  build?: { context?: string; dockerfile?: string; args?: Record<string, string> } | string;
  restart?: string;
  read_only?: boolean;
  user?: string;
  cap_add?: string[];
  cap_drop?: string[];
  security_opt?: string[];
  networks?: string[] | Record<string, unknown>;
  ports?: Array<string | number | Record<string, unknown>>;
  env_file?: string | string[];
  environment?: Record<string, string>;
  healthcheck?: { test?: unknown; disable?: boolean };
  deploy?: { resources?: { limits?: { memory?: string; cpus?: string } } };
  volumes?: string[];
  expose?: Array<string | number>;
  depends_on?: Record<string, { condition?: string }> | string[];
}
interface Model {
  services?: Record<string, Svc>;
  networks?: Record<string, { internal?: boolean; ipam?: { config?: Array<{ subnet?: string }> } }>;
  volumes?: Record<string, unknown>;
}

const base = readRepoYaml<Model>('compose.yaml');
const prod = readRepoYaml<Model>('compose.prod.yaml');
const prodServices = prod.services ?? {};
const baseServices = base.services ?? {};
/** Overlay keys win over the base file (shallow, which matches how these keys are overridden here). */
const effective = (name: string): Svc => ({ ...(baseServices[name] ?? {}), ...(prodServices[name] ?? {}) });
const allServiceNames = [...new Set([...Object.keys(baseServices), ...Object.keys(prodServices)])];
const SECRET_KEY = /(PASSWORD|SECRET|_KEY$|TOKEN|_AUTH$)/;

describe('Sprint 12 compose.prod.yaml (overlay on compose.yaml)', () => {
  it('is an overlay that adds api, web and caddy, tunes the base services, and never references the dev overlay', () => {
    expect(repoFileExists('compose.prod.yaml')).toBe(true);
    const added = Object.keys(prodServices).filter((n) => !baseServices[n]);
    expect(added.sort()).toEqual(['api', 'caddy', 'web']);
    expect(Object.keys(prodServices).filter((n) => baseServices[n]).length).toBeGreaterThan(0);
    expect(readRepoFile('compose.prod.yaml')).not.toMatch(/compose\.dev\.yaml/);
  });

  it('publishes nothing except the reverse proxy on 80 and 443', () => {
    expect(prodServices['caddy']?.ports?.map(String).sort()).toEqual(['443:443', '80:80']);
    for (const name of ['api', 'web']) expect(prodServices[name]?.ports ?? [], name).toEqual([]);
    for (const name of allServiceNames.filter((n) => n !== 'caddy')) {
      expect(effective(name).ports ?? [], `${name} must publish nothing`).toEqual([]);
    }
  });

  it('every service restarts unless stopped, except the one-shot garage-volumes job', () => {
    const bad = allServiceNames.filter((n) => n !== 'garage-volumes' && effective(n).restart !== 'unless-stopped');
    expect(bad).toEqual([]);
  });

  it('every service has a memory limit, and every long-running service has a healthcheck (the one-shot job is exempt)', () => {
    const noLimit = allServiceNames.filter((n) => !effective(n).deploy?.resources?.limits?.memory);
    expect(noLimit, 'services without memory limits').toEqual([]);
    const noHealth = allServiceNames.filter((n) => n !== 'garage-volumes' && !effective(n).healthcheck?.test);
    expect(noHealth).toEqual([]);
  });

  it('api, web and caddy are read-only, drop every capability and set no-new-privileges', () => {
    for (const name of ['api', 'web', 'caddy']) {
      const s = prodServices[name]!;
      expect(s.read_only, `${name} read_only`).toBe(true);
      expect(s.cap_drop ?? [], `${name} cap_drop`).toContain('ALL');
      expect(s.security_opt ?? [], `${name} security_opt`).toContain('no-new-privileges:true');
    }
  });

  it('caddy is the only overlay service with an added capability, and that capability is NET_BIND_SERVICE', () => {
    expect(prodServices['caddy']?.cap_add).toEqual(['NET_BIND_SERVICE']);
    expect(prodServices['api']?.cap_add ?? []).toEqual([]);
    expect(prodServices['web']?.cap_add ?? []).toEqual([]);
  });

  it('the front network is routable and carries only caddy, web and api; caddy never reaches data or voice', () => {
    const front = prod.networks?.['front'];
    expect(front?.internal ?? false, 'front must not be internal (it publishes 80/443)').toBe(false);
    expect(front?.ipam?.config?.map((c) => c.subnet)).toEqual(['10.0.40.0/24']);
    expect(prodServices['caddy']?.networks).toEqual(['front']);
    expect(prodServices['web']?.networks).toEqual(['front']);
    expect([...(prodServices['api']?.networks as string[])].sort()).toEqual(['data', 'front', 'voice']);
  });

  it('api and web use their Dockerfiles and do not run as root', () => {
    expect(prodServices['api']?.build).toMatchObject({ context: '.', dockerfile: 'apps/api/Dockerfile' });
    expect(prodServices['web']?.build).toMatchObject({ context: '.', dockerfile: 'apps/web/Dockerfile' });
    for (const name of ['api', 'web']) {
      const user = prodServices[name]?.user;
      expect(user === undefined || !/^(root|0)(:|$)/.test(user), `${name} user`).toBe(true);
    }
  });

  it('web receives NEXT_PUBLIC_API_URL as a build argument (Next inlines it at build time) and at runtime', () => {
    const args = (prodServices['web']?.build as { args?: Record<string, string> } | undefined)?.args ?? {};
    expect(args['NEXT_PUBLIC_API_URL']).toBe('https://api.${PUBLIC_DOMAIN:?PUBLIC_DOMAIN is required}');
    expect(prodServices['web']?.environment?.['NEXT_PUBLIC_API_URL']).toBe(args['NEXT_PUBLIC_API_URL']);
  });

  it('api gets its secrets from the env file and pins the security-relevant values in compose', () => {
    expect(prodServices['api']?.env_file).toBe('${AZID_ENV_FILE:-./.env.prod}');
    const env = prodServices['api']?.environment ?? {};
    expect(env['NODE_ENV']).toBe('production');
    expect(env['DEV_CREDENTIALS_ENABLED']).toBe('false');
    expect(env['AUTH_COOKIE_SECURE']).toBe('true');
    expect(env['TRUST_PROXY_HOPS']).toBe('1');
    expect(env['WEB_ORIGIN']).toBe('https://${PUBLIC_DOMAIN:?PUBLIC_DOMAIN is required}');
  });

  it('no overlay environment value is a literal secret', () => {
    const bad: string[] = [];
    for (const [name, svc] of Object.entries(prodServices)) {
      for (const [k, v] of Object.entries(svc.environment ?? {})) {
        if (SECRET_KEY.test(k) && !/^\$\{[A-Za-z_][A-Za-z0-9_]*:\?[^}]*\}$/.test(String(v))) bad.push(`${name}.${k}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('kamailio and coturn read TLS material from TLS_CERT_DIR instead of the dev certificates', () => {
    const kam = prodServices['kamailio']?.volumes ?? [];
    const turn = prodServices['coturn']?.volumes ?? [];
    expect(kam).toContain('${TLS_CERT_DIR:?TLS_CERT_DIR is required}:/etc/kamailio/certs:ro');
    expect(turn).toContain('${TLS_CERT_DIR:?TLS_CERT_DIR is required}:/etc/coturn/certs:ro');
  });

  it('caddy is pinned by tag and by the resolved multi-arch index digest, and mounts the repo Caddyfile read-only', () => {
    expect(prodServices['caddy']?.image).toBe(
      'caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0',
    );
    expect(prodServices['caddy']?.volumes).toContain('./infra/prod/Caddyfile:/etc/caddy/Caddyfile:ro');
    expect(prodServices['caddy']?.environment?.['PUBLIC_DOMAIN']).toBe('${PUBLIC_DOMAIN:?PUBLIC_DOMAIN is required}');
    expect(prodServices['caddy']?.environment?.['ACME_EMAIL']).toBe('${ACME_EMAIL:?ACME_EMAIL is required}');
  });

  it('every overlay service has a healthcheck and a memory limit, and depends on healthy data services for api', () => {
    for (const name of ['api', 'web', 'caddy']) expect(prodServices[name]?.healthcheck?.test, name).toBeTruthy();
    const deps = prodServices['api']?.depends_on as Record<string, { condition?: string }>;
    expect(deps['postgres']?.condition).toBe('service_healthy');
    expect(deps['redis']?.condition).toBe('service_healthy');
  });
});

describe('Sprint 12 Caddy reverse proxy (infra/prod/Caddyfile)', () => {
  const caddyfile = () => readRepoFile('infra', 'prod', 'Caddyfile');

  it('exists, uses LF line endings and does not serve plain HTTP sites', () => {
    expect(repoFileExists('infra', 'prod', 'Caddyfile')).toBe(true);
    expect(caddyfile().includes('\r')).toBe(false);
    expect(
      caddyfile()
        .split('\n')
        .filter((l) => /^\s*http:\/\//.test(l)),
    ).toEqual([]);
  });

  it('takes the single public domain from PUBLIC_DOMAIN (web on the apex, API on api.<domain>)', () => {
    const text = caddyfile();
    expect(text).toMatch(/^\{\$PUBLIC_DOMAIN\}\s*\{/m);
    expect(text).toMatch(/^api\.\{\$PUBLIC_DOMAIN\}\s*\{/m);
    expect(text).toContain('reverse_proxy web:3000');
    expect(text).toContain('reverse_proxy api:4000');
  });

  it('sends HSTS without the preload token', () => {
    const hsts = /Strict-Transport-Security\s+"([^"]+)"/.exec(caddyfile());
    expect(hsts, 'HSTS header').not.toBeNull();
    expect(hsts![1]).toMatch(/max-age=\d+/);
    expect(Number(/max-age=(\d+)/.exec(hsts![1]!)![1])).toBeGreaterThanOrEqual(31536000);
    expect(hsts![1]).not.toMatch(/preload/i);
  });

  it('sets the baseline security headers and removes the Server header', () => {
    const text = caddyfile();
    for (const h of ['X-Content-Type-Options "nosniff"', 'X-Frame-Options "DENY"', 'Referrer-Policy', 'Permissions-Policy', '-Server']) {
      expect(text, h).toContain(h);
    }
    // The softphone needs the microphone on its own origin only.
    expect(text).toMatch(/Permissions-Policy\s+"[^"]*microphone=\(self\)/);
  });

  it('turns the admin API off and serves only HTTP/1.1 and HTTP/2 (no UDP 443 is published)', () => {
    const text = caddyfile();
    expect(text).toMatch(/^\s*admin off\s*$/m);
    expect(text).toMatch(/protocols h1 h2\s*$/m);
  });
});

describe('Sprint 12 Dockerfiles (apps/api and apps/web)', () => {
  it('the web image takes NEXT_PUBLIC_API_URL as a build argument before `next build`, and keeps the L-f dev-tools clearing', () => {
    const df = readRepoFile('apps', 'web', 'Dockerfile');
    expect(df).toMatch(/^\s*ARG\s+NEXT_PUBLIC_API_URL=""\s*$/m);
    expect(df).toMatch(/^\s*ENV\s+NEXT_PUBLIC_API_URL=\$\{NEXT_PUBLIC_API_URL\}\s*$/m);
    const envPos = df.search(/ENV\s+NEXT_PUBLIC_API_URL=/);
    expect(envPos).toBeLessThan(df.search(/run build/));
    expect(df).not.toMatch(/^\s*ARG\s+NEXT_PUBLIC_AZID_DEV_TOOLS\b/m);
  });

  for (const df of ['apps/api/Dockerfile', 'apps/web/Dockerfile']) {
    it(`${df} is multi-stage, runs as the non-root node user, sets NODE_ENV=production and digest-pins its base`, () => {
      const text = readRepoFile(...df.split('/'));
      expect((text.match(/^FROM\s/gm) ?? []).length, 'stages').toBeGreaterThanOrEqual(3);
      expect(text).toMatch(/^USER node\s*$/m);
      expect(text).toMatch(/ENV\s+NODE_ENV=production/);
      // Every FROM that is not an earlier stage (base/build/runtime) must be pinned by digest.
      for (const m of text.matchAll(/^FROM\s+(\S+)/gm)) {
        if (!/^(base|build|runtime)$/.test(m[1]!)) expect(m[1], df).toMatch(/@sha256:[0-9a-f]{64}/);
      }
      expect(text.match(/^FROM\s+node:[^\s]+@sha256:[0-9a-f]{64}/gm)?.length ?? 0).toBeGreaterThan(0);
    });
  }
});

describe('Sprint 12 prod env template and prod-check (scripts/prod-check.mjs)', () => {
  const secret = () => randomBytes(32).toString('hex');
  const goodEnv = (): Record<string, string> => ({
    NODE_ENV: 'production',
    PUBLIC_DOMAIN: 'azidtalk.example.com',
    ACME_EMAIL: 'ops@azidtalk.example.com',
    WEB_ORIGIN: 'https://azidtalk.example.com',
    SIP_DOMAIN: 'azidtalk.example.com',
    SIP_WSS_URL: 'wss://sip.azidtalk.example.com:7443',
    TURN_REALM: 'azidtalk.example.com',
    TURN_URLS: 'turns:turn.azidtalk.example.com:443?transport=tcp',
    SIP_CREDENTIAL_TTL_SECONDS: '3600',
    TLS_CERT_DIR: '/srv/azidtalk/certs',
    DATABASE_URL: `postgresql://azid_app:${secret()}@postgres:5432/azidtalk`,
    DATABASE_MIGRATE_URL: `postgresql://azid_owner:${secret()}@postgres:5432/azidtalk`,
    REDIS_URL: `redis://azid_api:${secret()}@redis:6379`,
    AUTH_COOKIE_SECURE: 'true',
    DEV_CREDENTIALS_ENABLED: 'false',
    TRUST_PROXY_HOPS: '1',
    JWT_SECRET: secret(),
    JWT_ISSUER: 'azidtalk-api',
    JWT_AUDIENCE: 'azidtalk-web',
    POSTGRES_PASSWORD: secret(),
    AZID_OWNER_PASSWORD: secret(),
    AZID_APP_PASSWORD: secret(),
    REDIS_API_PASSWORD: secret(),
    REDIS_KAMAILIO_PASSWORD: secret(),
    KAMAILIO_AUTH_SECRET: secret(),
    TURN_AUTH_SECRET: secret(),
    CLICKHOUSE_PASSWORD: secret(),
    GARAGE_RPC_SECRET: secret(),
    GARAGE_DEFAULT_ACCESS_KEY: `GK${randomBytes(12).toString('hex')}`,
    GARAGE_DEFAULT_SECRET_KEY: secret(),
    FS_ESL_PASSWORD: secret(),
    FS_ESL_NODES: 'freeswitch:8021',
  });

  it('a complete, production-shaped env has no problems', () => {
    expect(checkProdEnv(goodEnv())).toEqual([]);
  });

  it('reports a missing key by name', () => {
    const env = goodEnv();
    delete env['JWT_SECRET'];
    expect(checkProdEnv(env).join('\n')).toMatch(/JWT_SECRET/);
  });

  it('reports a key that is still empty', () => {
    const env = goodEnv();
    env['POSTGRES_PASSWORD'] = '   ';
    expect(checkProdEnv(env).join('\n')).toMatch(/POSTGRES_PASSWORD/);
  });

  it('reports a placeholder left from the dev template', () => {
    const env = goodEnv();
    env['KAMAILIO_AUTH_SECRET'] = '__KAMAILIO_AUTH_SECRET__';
    expect(checkProdEnv(env).join('\n')).toMatch(/KAMAILIO_AUTH_SECRET/);
  });

  it('refuses DEV_CREDENTIALS_ENABLED=true', () => {
    const env = goodEnv();
    env['DEV_CREDENTIALS_ENABLED'] = 'true';
    expect(checkProdEnv(env).join('\n')).toMatch(/DEV_CREDENTIALS_ENABLED/);
  });

  it('refuses NODE_ENV other than production', () => {
    for (const v of ['development', 'test']) {
      const env = goodEnv();
      env['NODE_ENV'] = v;
      expect(checkProdEnv(env).join('\n'), v).toMatch(/NODE_ENV/);
    }
  });

  it('refuses AUTH_COOKIE_SECURE=false', () => {
    const env = goodEnv();
    env['AUTH_COOKIE_SECURE'] = 'false';
    expect(checkProdEnv(env).join('\n')).toMatch(/AUTH_COOKIE_SECURE/);
  });

  it('refuses the dev tools flag and a web origin that is not https on PUBLIC_DOMAIN', () => {
    const env = goodEnv();
    env['NEXT_PUBLIC_AZID_DEV_TOOLS'] = '1';
    env['WEB_ORIGIN'] = 'http://azidtalk.example.com';
    const out = checkProdEnv(env).join('\n');
    expect(out).toMatch(/NEXT_PUBLIC_AZID_DEV_TOOLS/);
    expect(out).toMatch(/WEB_ORIGIN/);
  });

  it('refuses a PUBLIC_DOMAIN that is localhost, an IP address or includes a scheme', () => {
    for (const d of ['localhost', '203.0.113.10', 'https://azidtalk.example.com']) {
      const env = goodEnv();
      env['PUBLIC_DOMAIN'] = d;
      expect(checkProdEnv(env).join('\n'), d).toMatch(/PUBLIC_DOMAIN/);
    }
  });

  it('refuses short signing secrets and a DATABASE_URL that uses the owner role', () => {
    const env = goodEnv();
    env['JWT_SECRET'] = 'short';
    env['DATABASE_URL'] = `postgresql://azid_owner:${secret()}@postgres:5432/azidtalk`;
    const out = checkProdEnv(env).join('\n');
    expect(out).toMatch(/JWT_SECRET/);
    expect(out).toMatch(/DATABASE_URL/);
  });

  it('never echoes a value in its messages', () => {
    const env = goodEnv();
    env['NODE_ENV'] = 'MARKER-VALUE-123';
    env['JWT_SECRET'] = 'MARKER-SECRET-456';
    const out = checkProdEnv(env).join('\n');
    expect(out).not.toMatch(/MARKER-VALUE-123|MARKER-SECRET-456/);
  });

  it('the committed template lists every required key, empty, so it can never pass the check as-is', () => {
    const text = readRepoFile('infra', 'prod', 'env.prod.example');
    const parsed = parseEnvText(text);
    for (const k of REQUIRED_PROD_KEYS) expect(parsed.has(k), `template missing ${k}`).toBe(true);
    expect([...parsed.entries()].filter(([k, v]) => REQUIRED_PROD_KEYS.includes(k) && v !== '')).toEqual([]);
    expect(checkProdEnv(Object.fromEntries(parsed)).length).toBeGreaterThan(0);
  });

  describe('command line', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'azid-prodcheck-'));
    const certDir = path.join(dir, 'certs');
    mkdirSync(certDir);
    writeFileSync(path.join(certDir, 'dev.crt'), 'placeholder-not-a-cert');
    writeFileSync(path.join(certDir, 'dev.key'), 'placeholder-not-a-key');
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const runCheck = (env: Record<string, string>, name: string) => {
      const file = path.join(dir, name);
      const withCerts = { ...env, TLS_CERT_DIR: certDir };
      writeFileSync(
        file,
        Object.entries(withCerts)
          .map(([k, v]) => `${k}=${v}`)
          .join('\n') + '\n',
      );
      return spawnSync(process.execPath, [fromRoot('scripts', 'prod-check.mjs'), '--file', file], {
        encoding: 'utf8',
        env: { PATH: process.env['PATH'] ?? '', SystemRoot: process.env['SystemRoot'] ?? '' },
        timeout: 20_000,
      });
    };

    it('exits 0 for a complete env file', () => {
      const res = runCheck(goodEnv(), 'good.env');
      expect(res.status, res.stderr + res.stdout).toBe(0);
    });

    it('exits 1 when the env file is missing or a key is empty, and the output names keys only', () => {
      const env = goodEnv();
      env['REDIS_API_PASSWORD'] = 'MARKER-REDIS-789';
      env['DEV_CREDENTIALS_ENABLED'] = 'true';
      const res = runCheck(env, 'bad.env');
      expect(res.status).toBe(1);
      expect(res.stdout + res.stderr).toMatch(/DEV_CREDENTIALS_ENABLED/);
      expect(res.stdout + res.stderr).not.toMatch(/MARKER-REDIS-789/);
      const missing = spawnSync(process.execPath, [fromRoot('scripts', 'prod-check.mjs'), '--file', path.join(dir, 'nope.env')], {
        encoding: 'utf8',
        env: { PATH: process.env['PATH'] ?? '', SystemRoot: process.env['SystemRoot'] ?? '' },
        timeout: 20_000,
      });
      expect(missing.status).toBe(1);
    });
  });
});

describe('Sprint 12 backup and restore scripts', () => {
  it('names dumps by UTC timestamp so they sort by age', () => {
    expect(backupFileName(new Date('2026-12-04T03:04:05Z'))).toBe('azidtalk-20261204T030405Z.dump');
    expect(DUMP_PATTERN.test('azidtalk-20261204T030405Z.dump')).toBe(true);
    expect(DUMP_PATTERN.test('azidtalk-20261204T030405Z.dump.partial')).toBe(false);
  });

  it('prunes everything except the newest N dumps and ignores files that are not dumps', () => {
    const names = [
      'azidtalk-20261201T000000Z.dump',
      'azidtalk-20261203T000000Z.dump',
      'azidtalk-20261202T000000Z.dump',
      'notes.txt',
      'azidtalk-20261204T000000Z.dump.partial',
    ];
    expect(pruneCandidates(names, 2)).toEqual(['azidtalk-20261201T000000Z.dump']);
    expect(pruneCandidates(names, 10)).toEqual([]);
    expect(() => pruneCandidates(names, 0)).toThrow();
  });

  it('restores only into a new scratch database, never into a live or system database', () => {
    for (const live of ['azidtalk', 'azidtalk_test', 'postgres', 'template0', 'template1']) {
      expect(() => assertRestoreTarget(live), live).toThrow();
    }
    expect(() => assertRestoreTarget('Drill; DROP DATABASE azidtalk')).toThrow();
    expect(() => assertRestoreTarget('ab')).toThrow();
    expect(assertRestoreTarget('azidtalk_restore_drill')).toBe('azidtalk_restore_drill');
  });

  it('the backup uses a custom-format pg_dump, writes to a partial file, verifies it and renames it last', () => {
    const src = readRepoFile('scripts', 'backup-postgres.mjs');
    expect(src).toContain('pg_dump');
    expect(src).toContain("'-Fc'");
    expect(src).toMatch(/\.partial/);
    expect(src).toContain('pg_restore');
    expect(src).toMatch(/renameSync\(/);
    expect(src).not.toMatch(/--clean|DROP DATABASE/);
  });

  it('the restore never drops an existing database and stops on the first restore error', () => {
    const src = readRepoFile('scripts', 'restore-postgres.mjs');
    expect(src).not.toMatch(/DROP DATABASE\s+"?azidtalk\b/);
    expect(src).toContain('--exit-on-error');
    expect(src).toContain('pg_restore');
  });
});

describe('Sprint 12 CI workflow extension (.github/workflows/ci.yml)', () => {
  interface Wf {
    on?: Record<string, unknown>;
    jobs?: Record<string, { if?: string; steps?: Array<{ run?: string; uses?: string }> }>;
  }
  const wf = () => readRepoYaml<Wf>('.github', 'workflows', 'ci.yml');

  it('keeps every existing job and adds prod-config and prod-drill', () => {
    const jobs = Object.keys(wf().jobs ?? {});
    for (const j of [
      'lint',
      'typecheck',
      'unit',
      'integration',
      'docker-build',
      'changes',
      'infra-smoke',
      'e2e',
      'prod-config',
      'prod-drill',
    ]) {
      expect(jobs, j).toContain(j);
    }
  });

  it('re-runs pull requests when a label is added, so the run-smoke label can start the drill', () => {
    const pr = wf().on?.['pull_request'] as { types?: string[] } | null;
    expect(pr?.types ?? []).toContain('labeled');
  });

  it('prod-config validates compose.prod.yaml with the base file and a generated env, without printing it', () => {
    const job = wf().jobs?.['prod-config'];
    const runs = (job?.steps ?? []).map((s) => s.run ?? '').join('\n');
    expect(runs).toContain('compose.prod.yaml');
    expect(runs).toMatch(/config --quiet/);
    expect(runs).not.toMatch(/docker compose[^\n]*config(?![^\n]*--quiet)/);
  });

  it('prod-drill runs only behind the run-smoke label or on manual dispatch', () => {
    const cond = wf().jobs?.['prod-drill']?.if ?? '';
    expect(cond).toContain('workflow_dispatch');
    expect(cond).toContain("contains(github.event.pull_request.labels.*.name, 'run-smoke')");
  });

  it('prod-drill dumps, restores into a scratch database and checks the sentinel table', () => {
    const runs = (wf().jobs?.['prod-drill']?.steps ?? []).map((s) => s.run ?? '').join('\n');
    expect(runs).toContain('scripts/backup-postgres.mjs');
    expect(runs).toContain('scripts/restore-postgres.mjs');
    expect(runs).toContain('--expect-table restore_drill');
    expect(runs).toContain('--drop-after');
  });
});

describe('Sprint 12 vault note and index', () => {
  const note = () => readRepoFile('AZID_TALK_VAULT', '05_Execution_Roadmap', '35_Production_Deployment.md');

  it('note 35 has frontmatter with title, status (draft: never run) and created, and links the master index', () => {
    const text = note();
    expect(text).toMatch(/^---\n[\s\S]*?^title:/m);
    expect(text).toMatch(/^status: draft$/m);
    expect(text).toMatch(/^created: \d{4}-\d{2}-\d{2}$/m);
    expect(text).toMatch(/## 🔗 Related Modules[\s\S]*\[\[00_Master_Architecture_Index\]\]/);
  });

  it('the master index lists note 35', () => {
    expect(readRepoFile('AZID_TALK_VAULT', '00_Index', '00_Master_Architecture_Index.md')).toContain('[[35_Production_Deployment]]');
  });

  it('backups are git-ignored', () => {
    expect(readRepoFile('.gitignore')).toMatch(/^backups\/$/m);
  });
});
