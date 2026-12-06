// Spec 19 §8 1.2 Compose — `.env.example`, `.env` ignore, scripts/gen-env.mjs (U)
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { DEV_COMPOSE_FILE, composeVarRefs, readComposeDevText, readComposeText } from '../helpers/compose.js';
import { SECRET_KEYS, SPEC_ENV_KEYS, SPRINT2_ENV_KEYS, fromRoot, git, parseDotenv, readRepoFile, run } from '../helpers/repo.js';

/** Variables Docker Compose sets itself / that are never in .env. */
const COMPOSE_BUILTINS = new Set<string>([]);

async function envSchemaKeys(): Promise<string[]> {
  const mod = (await import(pathToFileURL(fromRoot('apps', 'api', 'src', 'config', 'env.schema.ts')).href)) as {
    envSchema?: { shape?: Record<string, unknown>; def?: { in?: { shape?: Record<string, unknown> } } };
  };
  const schema = mod.envSchema;
  if (!schema) throw new Error('apps/api/src/config/env.schema.ts does not export `envSchema`');
  const shape = schema.shape ?? schema.def?.in?.shape;
  if (!shape) throw new Error('envSchema is not a z.object (no .shape)');
  return Object.keys(shape);
}

function readExample(): Map<string, string> {
  return parseDotenv(readRepoFile('.env.example'));
}

describe('1.2 `.env.example`', () => {
  it('`.env.example` lists every variable used in `compose.yaml` and `env.schema.ts`', async () => {
    const example = readExample();
    const composeVars = new Set(
      [...composeVarRefs(readComposeText()), ...(existsSync(fromRoot(DEV_COMPOSE_FILE)) ? composeVarRefs(readComposeDevText()) : [])].map(
        (r) => r.name,
      ),
    );
    const schemaVars = await envSchemaKeys();
    expect(schemaVars).toEqual(
      expect.arrayContaining(['NODE_ENV', 'PORT', 'DATABASE_URL', 'JWT_SECRET', 'JWT_ISSUER', 'JWT_AUDIENCE', 'WEB_ORIGIN']),
    );
    const missing = [...new Set([...composeVars, ...schemaVars, ...SPEC_ENV_KEYS])]
      .filter((k) => !COMPOSE_BUILTINS.has(k))
      .filter((k) => !example.has(k))
      .sort();
    expect(missing).toEqual([]);
  });

  it('every secret in `.env.example` is empty', () => {
    const example = readExample();
    const filled: string[] = [];
    for (const key of SECRET_KEYS) {
      expect(example.has(key), `${key} missing from .env.example`).toBe(true);
      if (example.get(key) !== '') filled.push(key);
    }
    // Anything else that looks like a secret must be empty too.
    for (const [key, value] of example) {
      if (/(PASSWORD|SECRET|_KEY$|TOKEN)/.test(key) && value !== '' && !filled.includes(key)) filled.push(key);
    }
    expect(filled).toEqual([]);
    // URLs only carry placeholders, never a password.
    for (const key of ['DATABASE_URL', 'DATABASE_MIGRATE_URL', 'TEST_DATABASE_URL', 'TEST_DATABASE_MIGRATE_URL']) {
      expect(example.get(key), key).toMatch(/^postgresql:\/\/azid_(app|owner):__AZID_(APP|OWNER)_PASSWORD__@/);
    }
  });

  it('`COMPOSE_FILE` loads base then dev overlay, with `COMPOSE_PATH_SEPARATOR`; neither is a secret', () => {
    const example = readExample();
    const sep = example.get('COMPOSE_PATH_SEPARATOR');
    const files = example.get('COMPOSE_FILE');
    expect(sep, 'COMPOSE_PATH_SEPARATOR missing or empty').toBeTruthy();
    expect(files, 'COMPOSE_FILE missing or empty').toBeTruthy();
    // Base first, dev overlay second (later files override earlier ones), nothing else.
    expect(files!.split(sep!)).toEqual(['compose.yaml', DEV_COMPOSE_FILE]);
    for (const k of ['COMPOSE_FILE', 'COMPOSE_PATH_SEPARATOR']) {
      expect((SECRET_KEYS as readonly string[]).includes(k), k).toBe(false);
      expect(k).not.toMatch(/(PASSWORD|SECRET|_KEY$|TOKEN)/);
    }
  });

  it('2: `.env.example` has the §5 keys with secrets empty, and no `REDIS_PASSWORD`', () => {
    const example = readExample();
    for (const k of SPRINT2_ENV_KEYS) expect(example.has(k), `${k} missing`).toBe(true);
    expect(example.has('REDIS_PASSWORD'), 'REDIS_PASSWORD must be removed').toBe(false);
    for (const k of ['KAMAILIO_AUTH_SECRET', 'REDIS_API_PASSWORD', 'REDIS_KAMAILIO_PASSWORD', 'KAMAILIO_AUTH_SECRET_PREV']) {
      expect(example.get(k), k).toBe('');
    }
    expect(Object.fromEntries([...example].filter(([k]) => (SPRINT2_ENV_KEYS as readonly string[]).includes(k)))).toEqual({
      KAMAILIO_AUTH_SECRET: '',
      REDIS_API_PASSWORD: '',
      REDIS_KAMAILIO_PASSWORD: '',
      KAMAILIO_AUTH_SECRET_PREV: '',
      SIP_DOMAIN: 'azidtalk.local',
      SIP_WSS_URL: 'wss://localhost:7443',
      TURN_URLS: 'turn:127.0.0.1:3478?transport=udp,turn:127.0.0.1:3478?transport=tcp,turns:localhost:5349?transport=tcp',
      // Spec 21 D5: the SIP TTL dropped to 1 h (TURN_CREDENTIAL_TTL_SECONDS is 1 h too since spike S7, checked below).
      SIP_CREDENTIAL_TTL_SECONDS: '3600',
      REDIS_URL: 'redis://azid_api:__REDIS_API_PASSWORD__@127.0.0.1:6379',
      DEV_CREDENTIALS_ENABLED: 'true',
      NEXT_PUBLIC_AZID_DEV_TOOLS: '1',
    });
  });

  it('3: `.env.example` has the spec 21 §5 keys and values; `DEV_FIXTURE_PASSWORD` is an empty secret', () => {
    const example = readExample();
    expect({
      TURN_CREDENTIAL_TTL_SECONDS: example.get('TURN_CREDENTIAL_TTL_SECONDS'),
      FS_ESL_NODES: example.get('FS_ESL_NODES'),
      AUTH_COOKIE_SECURE: example.get('AUTH_COOKIE_SECURE'),
      TRUST_PROXY_HOPS: example.get('TRUST_PROXY_HOPS'),
      DEV_FIXTURE_PASSWORD: example.get('DEV_FIXTURE_PASSWORD'),
      SIP_CREDENTIAL_TTL_SECONDS: example.get('SIP_CREDENTIAL_TTL_SECONDS'),
    }).toEqual({
      // D5 revised (spike S7): coturn only checks the timestamp on Allocate, so the TURN TTL matches the SIP TTL.
      TURN_CREDENTIAL_TTL_SECONDS: '3600',
      FS_ESL_NODES: '127.0.0.1:8021',
      AUTH_COOKIE_SECURE: 'true',
      TRUST_PROXY_HOPS: '0',
      DEV_FIXTURE_PASSWORD: '',
      SIP_CREDENTIAL_TTL_SECONDS: '3600',
    });
  });

  it('`.env` is git-ignored (`git check-ignore`)', async () => {
    readRepoFile('.gitignore');
    for (const p of ['.env', '.env.local', 'apps/api/.env']) {
      const res = await git(['check-ignore', '-q', '--no-index', p]);
      expect(res.code, `${p} is not ignored`).toBe(0);
    }
    const example = await git(['check-ignore', '-q', '--no-index', '.env.example']);
    expect(example.code, '.env.example must NOT be ignored').toBe(1);
  });
});

describe('1.2 gen-env (`scripts/gen-env.mjs`)', () => {
  const tmpDirs: string[] = [];
  afterAll(() => {
    for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  });

  /** Copies gen-env + .env.example into an isolated fake repo so the real `.env` is never touched. */
  function sandbox(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'azid-gen-env-'));
    tmpDirs.push(dir);
    mkdirSync(path.join(dir, 'scripts'));
    copyFileSync(fromRoot('scripts', 'gen-env.mjs'), path.join(dir, 'scripts', 'gen-env.mjs'));
    copyFileSync(fromRoot('.env.example'), path.join(dir, '.env.example'));
    return dir;
  }

  async function genEnv(dir: string) {
    return run(process.execPath, [path.join(dir, 'scripts', 'gen-env.mjs')], { cwd: dir, timeoutMs: 20_000 });
  }

  /** Bytes of entropy carried by a URL-safe encoded secret (hex or base64url). */
  function encodedBytes(value: string): number {
    if (/^[0-9a-f]+$/i.test(value)) return Math.floor(value.length / 2);
    if (/^[A-Za-z0-9_-]+$/.test(value)) return Math.floor((value.length * 6) / 8);
    return 0; // not URL-safe -> would break the DATABASE_URL substitution
  }

  it('gen-env fills every secret with at least 32 random bytes', async () => {
    const d1 = sandbox();
    const d2 = sandbox();
    const r1 = await genEnv(d1);
    const r2 = await genEnv(d2);
    expect(r1.code, r1.stderr).toBe(0);
    expect(r2.code, r2.stderr).toBe(0);
    const e1 = parseDotenv(readFileSync(path.join(d1, '.env'), 'utf8'));
    const e2 = parseDotenv(readFileSync(path.join(d2, '.env'), 'utf8'));
    const values: string[] = [];
    for (const key of SECRET_KEYS) {
      const v = e1.get(key) ?? '';
      expect(v, `${key} empty`).not.toBe('');
      if (key !== 'GARAGE_DEFAULT_ACCESS_KEY') {
        // The access key is an identifier with a fixed GK+24hex format; checked below.
        expect(encodedBytes(v), `${key}="${v.length} chars" must be hex/base64url of >=32 bytes`).toBeGreaterThanOrEqual(32);
      }
      expect(v, `${key} identical across two runs — not random`).not.toBe(e2.get(key));
      values.push(v);
    }
    expect(new Set(values).size, 'two secrets share a value').toBe(values.length);
    // Non-secret values are copied through unchanged.
    expect(e1.get('JWT_ISSUER')).toBe('azidtalk-api');
    expect(e1.get('GARAGE_DEFAULT_BUCKET')).toBe('azidtalk-recordings');
    // Compose project settings are copied through verbatim.
    const example = readExample();
    for (const k of ['COMPOSE_FILE', 'COMPOSE_PATH_SEPARATOR']) {
      expect(e1.get(k), `${k} not kept by gen-env`).toBe(example.get(k));
      expect(e1.get(k), k).toBeTruthy();
    }
  });

  it('gen-env substitutes the URL placeholders', async () => {
    const dir = sandbox();
    const res = await genEnv(dir);
    expect(res.code, res.stderr).toBe(0);
    const text = readFileSync(path.join(dir, '.env'), 'utf8');
    expect(text).not.toMatch(/__[A-Z0-9_]+__/);
    const env = parseDotenv(text);
    const app = env.get('AZID_APP_PASSWORD')!;
    const owner = env.get('AZID_OWNER_PASSWORD')!;
    expect(env.get('DATABASE_URL')).toBe(`postgresql://azid_app:${app}@127.0.0.1:5432/azidtalk`);
    expect(env.get('DATABASE_MIGRATE_URL')).toBe(`postgresql://azid_owner:${owner}@127.0.0.1:5432/azidtalk`);
    expect(env.get('TEST_DATABASE_URL')).toBe(`postgresql://azid_app:${app}@127.0.0.1:5432/azidtalk_test`);
    expect(env.get('TEST_DATABASE_MIGRATE_URL')).toBe(`postgresql://azid_owner:${owner}@127.0.0.1:5432/azidtalk_test`);
    expect(() => new URL(env.get('DATABASE_URL')!)).not.toThrow();
  });

  it('gen-env refuses to overwrite an existing file', async () => {
    const dir = sandbox();
    const existing = 'JWT_SECRET=keep-me-do-not-overwrite\n';
    writeFileSync(path.join(dir, '.env'), existing);
    const res = await genEnv(dir);
    expect(res.code, 'gen-env must exit non-zero when .env exists').not.toBe(0);
    expect(readFileSync(path.join(dir, '.env'), 'utf8')).toBe(existing);
  });

  it('2: gen-env fills the new secrets and the `REDIS_URL` placeholder', async () => {
    const dir = sandbox();
    const res = await genEnv(dir);
    expect(res.code, res.stderr).toBe(0);
    const text = readFileSync(path.join(dir, '.env'), 'utf8');
    const env = parseDotenv(text);
    for (const k of ['KAMAILIO_AUTH_SECRET', 'REDIS_API_PASSWORD', 'REDIS_KAMAILIO_PASSWORD']) {
      expect(env.get(k), k).toMatch(/^[0-9a-f]{64,}$/);
    }
    expect(env.get('REDIS_API_PASSWORD')).not.toBe(env.get('REDIS_KAMAILIO_PASSWORD'));
    expect(env.get('REDIS_URL')).toBe(`redis://azid_api:${env.get('REDIS_API_PASSWORD')}@127.0.0.1:6379`);
    // §14: the rotation slot is never generated.
    expect(env.has('KAMAILIO_AUTH_SECRET_PREV')).toBe(true);
    expect(env.get('KAMAILIO_AUTH_SECRET_PREV')).toBe('');
    // No secret value is printed.
    for (const k of ['KAMAILIO_AUTH_SECRET', 'REDIS_API_PASSWORD', 'REDIS_KAMAILIO_PASSWORD']) {
      expect(`${res.stdout}${res.stderr}`).not.toContain(env.get(k)!);
    }
  });

  it('2: gen-env `--add-missing` keeps existing values, appends only missing keys, and a second run is a no-op', async () => {
    const dir = sandbox();
    // A Sprint 1-era .env: some keys present (with values that must survive), the Sprint 2 keys missing.
    const sprint1 = [
      '# my local edits',
      'JWT_SECRET=keep-me-jwt-secret-0123456789abcdef0123456789',
      'POSTGRES_PASSWORD=keep-me-pg',
      'AZID_APP_PASSWORD=keepmeapp',
      'AZID_OWNER_PASSWORD=keepmeowner',
      'REDIS_PASSWORD=stale-but-left-alone',
      'WEB_ORIGIN=http://localhost:3999',
      '',
    ].join('\n');
    const envFile = path.join(dir, '.env');
    writeFileSync(envFile, sprint1);
    const run1 = await run(process.execPath, [path.join(dir, 'scripts', 'gen-env.mjs'), '--add-missing'], { cwd: dir, timeoutMs: 20_000 });
    expect(run1.code, run1.stderr).toBe(0);
    const after1 = readFileSync(envFile, 'utf8');
    // Existing text is an untouched prefix: nothing changed, nothing removed or reordered.
    expect(after1.startsWith(sprint1), 'existing lines were modified').toBe(true);
    const env1 = parseDotenv(after1);
    expect(env1.get('JWT_SECRET')).toBe('keep-me-jwt-secret-0123456789abcdef0123456789');
    expect(env1.get('WEB_ORIGIN')).toBe('http://localhost:3999');
    expect(env1.get('REDIS_PASSWORD'), 'stale keys are left in place').toBe('stale-but-left-alone');
    // Every example key now exists exactly once.
    const keys = after1
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && l.includes('='))
      .map((l) => l.slice(0, l.indexOf('=')));
    expect(keys.length, 'duplicate keys').toBe(new Set(keys).size);
    for (const k of readExample().keys()) expect(env1.has(k), `${k} not appended`).toBe(true);
    for (const k of ['KAMAILIO_AUTH_SECRET', 'REDIS_API_PASSWORD', 'REDIS_KAMAILIO_PASSWORD'])
      expect(env1.get(k), k).toMatch(/^[0-9a-f]{64}$/);
    // Placeholders in appended keys resolve against EXISTING values first.
    expect(env1.get('DATABASE_URL')).toBe('postgresql://azid_app:keepmeapp@127.0.0.1:5432/azidtalk');
    expect(env1.get('REDIS_URL')).toBe(`redis://azid_api:${env1.get('REDIS_API_PASSWORD')}@127.0.0.1:6379`);
    expect(env1.get('KAMAILIO_AUTH_SECRET_PREV')).toBe('');
    // Second run: byte-for-byte no-op.
    const run2 = await run(process.execPath, [path.join(dir, 'scripts', 'gen-env.mjs'), '--add-missing'], { cwd: dir, timeoutMs: 20_000 });
    expect(run2.code, run2.stderr).toBe(0);
    expect(readFileSync(envFile, 'utf8')).toBe(after1);
    // Secrets never printed.
    for (const k of ['KAMAILIO_AUTH_SECRET', 'REDIS_API_PASSWORD', 'JWT_SECRET']) {
      expect(`${run1.stdout}${run1.stderr}${run2.stdout}${run2.stderr}`).not.toContain(env1.get(k)!);
    }
  });

  it('the garage key matches `^GK[0-9a-f]{24}$`', async () => {
    const dir = sandbox();
    const res = await genEnv(dir);
    expect(res.code, res.stderr).toBe(0);
    const env = parseDotenv(readFileSync(path.join(dir, '.env'), 'utf8'));
    expect(env.get('GARAGE_DEFAULT_ACCESS_KEY')).toMatch(/^GK[0-9a-f]{24}$/);
    expect(env.get('GARAGE_RPC_SECRET')).toMatch(/^[0-9a-f]{64}$/);
    expect(env.get('GARAGE_DEFAULT_SECRET_KEY')).toMatch(/^[0-9a-f]{64}$/);
  });
});
