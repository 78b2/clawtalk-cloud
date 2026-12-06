// Spec 19 §8 1.1 Monorepo (U)
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fromRoot, git, isDir, readRepoFile, readRepoJson, readRepoYaml, repoFileExists, runPnpm, walkFiles } from '../helpers/repo.js';

interface PackageJson {
  name?: string;
  packageManager?: string;
  engines?: { node?: string };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

interface Lockfile {
  lockfileVersion?: string;
  importers?: Record<string, Record<string, Record<string, { specifier?: string; version?: string }>>>;
  packages?: Record<string, unknown>;
  snapshots?: Record<string, unknown>;
}

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
const EXACT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Expands the `packages:` globs from pnpm-workspace.yaml (only `dir/*` and literal dirs are used here). */
function workspacePackageDirs(): string[] {
  const ws = readRepoYaml<{ packages?: string[] }>('pnpm-workspace.yaml');
  const dirs = new Set<string>(['.']);
  for (const pattern of ws.packages ?? []) {
    if (pattern.startsWith('!')) continue;
    if (pattern.endsWith('/*')) {
      const base = pattern.slice(0, -2);
      const abs = fromRoot(...base.split('/'));
      if (!isDir(abs)) continue;
      for (const entry of readdirSync(abs, { withFileTypes: true })) {
        if (entry.isDirectory() && existsSync(path.join(abs, entry.name, 'package.json'))) {
          dirs.add(`${base}/${entry.name}`);
        }
      }
    } else if (!pattern.includes('*')) {
      if (existsSync(fromRoot(...pattern.split('/'), 'package.json'))) dirs.add(pattern);
    } else {
      throw new Error(`Unsupported workspace glob in pnpm-workspace.yaml: ${pattern}`);
    }
  }
  return [...dirs].sort();
}

function readPkg(dir: string): PackageJson {
  return readRepoJson<PackageJson>(...(dir === '.' ? [] : dir.split('/')), 'package.json');
}

/** `@scope/name@1.2.3(peer@x)` -> `@scope/name` */
function lockKeyName(key: string): string {
  const bare = key.replace(/^\//, '').replace(/\(.*$/, '');
  const at = bare.lastIndexOf('@');
  return at > 0 ? bare.slice(0, at) : bare;
}

/** Every package name that appears anywhere in the dependency graph: manifests + lockfile. */
function allDependencyNames(): Set<string> {
  const names = new Set<string>();
  for (const dir of workspacePackageDirs()) {
    const pkg = readPkg(dir);
    for (const field of [...DEP_FIELDS, 'peerDependencies'] as const) {
      for (const name of Object.keys(pkg[field] ?? {})) names.add(name);
    }
  }
  const lock = readRepoYaml<Lockfile>('pnpm-lock.yaml');
  for (const key of Object.keys(lock.packages ?? {})) names.add(lockKeyName(key));
  for (const key of Object.keys(lock.snapshots ?? {})) names.add(lockKeyName(key));
  for (const importer of Object.values(lock.importers ?? {})) {
    for (const group of Object.values(importer ?? {})) {
      if (group && typeof group === 'object') for (const name of Object.keys(group)) names.add(name);
    }
  }
  return names;
}

/** Glob-ish matcher: `@scope/*`, `prefix*`, or exact. */
function matchesBanned(name: string, pattern: string): boolean {
  if (pattern.endsWith('/*')) return name.startsWith(pattern.slice(0, -1));
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1));
  return name === pattern;
}

const BANNED_AI = [
  // LLM SDKs
  'openai',
  '@anthropic-ai/*',
  '@google/generative-ai',
  'langchain',
  '@langchain/*',
  // ML runtimes and models
  '@tensorflow/*',
  'onnxruntime*',
  '@xenova/transformers',
  '@huggingface/*',
  // Speech-to-text
  '@deepgram/*',
  'assemblyai',
  'microsoft-cognitiveservices-speech-sdk',
];

const BANNED_NON_WEB = ['react-native', 'expo', 'electron', '@capacitor/*', '@tauri-apps/*'];

function bannedHits(patterns: string[]): string[] {
  const hits: string[] = [];
  for (const name of allDependencyNames()) {
    for (const p of patterns) if (matchesBanned(name, p)) hits.push(`${name} (banned by ${p})`);
  }
  return hits.sort();
}

describe('1.1 Monorepo (repo-hygiene)', () => {
  it('root pins `packageManager pnpm@12.21.0`, engines `node >=26.13.1 <27`', () => {
    const root = readPkg('.');
    expect(root.packageManager).toBe('pnpm@12.21.0');
    expect(root.engines?.node).toBe('>=26.13.1 <27');
  });

  it('every workspace dependency is exact (no `^ ~ * x latest`)', () => {
    const dirs = workspacePackageDirs();
    // The spec layout's workspace packages must all be present and covered by this check.
    for (const expected of ['.', 'apps/api', 'apps/web', 'packages/shared-types', 'packages/config', 'tests']) {
      expect(dirs, `workspace package missing: ${expected}`).toContain(expected);
    }
    const offenders: string[] = [];
    for (const dir of dirs) {
      const pkg = readPkg(dir);
      for (const field of DEP_FIELDS) {
        for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
          if (spec.startsWith('workspace:')) continue; // internal links are not version ranges
          if (!EXACT_SEMVER.test(spec)) offenders.push(`${dir}/package.json ${field}.${name} = "${spec}"`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('typescript resolves to 6.0.3 for every importer in `pnpm-lock.yaml`', () => {
    const lock = readRepoYaml<Lockfile>('pnpm-lock.yaml');
    const importers = lock.importers ?? {};
    const seen: string[] = [];
    const wrong: string[] = [];
    for (const [importer, groups] of Object.entries(importers)) {
      for (const [group, deps] of Object.entries(groups ?? {})) {
        const ts = (deps as Record<string, { version?: string }> | undefined)?.['typescript'];
        if (!ts) continue;
        const version = String(ts.version ?? '').replace(/\(.*$/, '');
        seen.push(importer);
        if (version !== '6.0.3') wrong.push(`${importer} ${group}: typescript@${version}`);
      }
    }
    expect(seen.length, 'no importer depends on typescript').toBeGreaterThan(0);
    expect(seen).toContain('.');
    expect(wrong).toEqual([]);
  });

  it('zero-AI guardrail: LLM SDKs, ML runtimes/models and speech-to-text packages are banned', () => {
    // Self-check the matcher so a broken matcher can't make this test vacuous.
    expect(matchesBanned('onnxruntime-node', 'onnxruntime*')).toBe(true);
    expect(matchesBanned('@langchain/core', '@langchain/*')).toBe(true);
    expect(matchesBanned('openai-ish', 'openai')).toBe(false);
    expect(bannedHits(BANNED_AI)).toEqual([]);
  });

  it('web-only guardrail: no `react-native`, `expo`, `electron`, `@capacitor/*`, `@tauri-apps/*`', () => {
    expect(matchesBanned('@capacitor/core', '@capacitor/*')).toBe(true);
    expect(bannedHits(BANNED_NON_WEB)).toEqual([]);
  });

  it('`*.sh`, `*.cfg`, `*.xml`, `*.toml` under `infra/` use LF line endings', () => {
    const files = walkFiles(fromRoot('infra')).filter((f) => /\.(sh|cfg|xml|toml)$/.test(f));
    const rel = files.map((f) => path.relative(fromRoot(), f).split(path.sep).join('/'));
    // The spec's infra files must exist, so the check isn't vacuous.
    for (const expected of [
      'infra/postgres/init/01-roles.sh',
      'infra/kamailio/kamailio.cfg',
      'infra/garage/garage.toml',
      'infra/freeswitch/conf/freeswitch.xml',
    ]) {
      expect(rel, `missing ${expected}`).toContain(expected);
    }
    const crlf = files.filter((f) => readFileSync(f, 'latin1').includes('\r'));
    expect(crlf.map((f) => path.relative(fromRoot(), f))).toEqual([]);
  });

  it('`.gitattributes` forces `eol=lf` for `*.sh`', async () => {
    expect(repoFileExists('.gitattributes'), '.gitattributes is missing').toBe(true);
    readRepoFile('.gitattributes');
    // Ask git itself how it will treat a shell script (works for paths that don't exist yet).
    const res = await git(['check-attr', 'eol', '--', 'infra/postgres/init/01-roles.sh', 'scripts/any.sh']);
    expect(res.code, res.stderr).toBe(0);
    const lines = res.stdout.trim().split(/\r?\n/);
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toMatch(/: eol: lf$/);
  });

  const cleanBuild = process.env.CI || process.env.AZID_CLEAN_BUILD === '1';
  if (!cleanBuild) {
    console.warn(
      '[repo-hygiene] SKIP "CI: pnpm turbo run build succeeds from a clean clone" — runs only when CI or AZID_CLEAN_BUILD=1 is set.',
    );
  }
  it.skipIf(!cleanBuild)(
    'CI: `pnpm turbo run build` succeeds from a clean clone',
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'azid-clean-clone-'));
      try {
        const clone = await git(['clone', '--quiet', '--no-hardlinks', fromRoot(), dir], os.tmpdir());
        expect(clone.code, clone.stderr).toBe(0);
        const install = await runPnpm(['install', '--frozen-lockfile'], { cwd: dir, timeoutMs: 900_000 });
        expect(install.code, install.stderr || install.stdout).toBe(0);
        const build = await runPnpm(['turbo', 'run', 'build'], { cwd: dir, timeoutMs: 900_000 });
        expect(build.code, build.stderr || build.stdout).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    1_800_000,
  );
});
