// Sprint 1 hardening (U) — static checks for M1 (.dockerignore), M2 (source commit pins), M3 (ESL ACL),
// L8 (PUBLIC CONNECT revoked) and the CI base-only compose wiring.
import { describe, expect, it } from 'vitest';
import { readRepoFile, readRepoYaml } from '../helpers/repo.js';

/** Minimal .dockerignore evaluator: Go filepath.Match + `**`, `!` negation, last match wins, parent dirs count. */
function dockerignored(patterns: string[], file: string): boolean {
  const toRe = (p: string) => {
    let re = '';
    for (let i = 0; i < p.length; i++) {
      const c = p[i]!;
      if (c === '*' && p[i + 1] === '*') {
        if (p[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else if (c === '*') re += '[^/]*';
      else if (c === '?') re += '[^/]';
      else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`^${re}$`);
  };
  const parts = file.split('/');
  const candidates = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  let ignored = false;
  for (const raw of patterns) {
    const neg = raw.startsWith('!');
    const p = (neg ? raw.slice(1) : raw).replace(/^\/+/, '').replace(/\/+$/, '');
    const re = toRe(p);
    if (candidates.some((c) => re.test(c))) ignored = !neg;
  }
  return ignored;
}

function dockerignorePatterns(): string[] {
  return readRepoFile('.dockerignore')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

function argDefaults(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const a of text.matchAll(/^\s*ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(\S+))?/gm)) m.set(a[1]!, (a[2] ?? '').replace(/^["']|["']$/g, ''));
  return m;
}

/** Joins backslash-continued Dockerfile lines into logical instructions. */
function instructions(text: string): string[] {
  return text.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
}

function commitPinProblems(dockerfile: string, vars: string[]): string[] {
  const text = readRepoFile(...dockerfile.split('/'));
  const args = argDefaults(text);
  const runs = instructions(text).filter((l) => /^\s*RUN\b/.test(l));
  const problems: string[] = [];
  for (const v of vars) {
    if (!/^[0-9a-f]{40}$/.test(args.get(v) ?? ''))
      problems.push(`${dockerfile}: ARG ${v} missing or not a 40-hex commit (got "${args.get(v) ?? ''}")`);
    const ref = new RegExp(`\\$\\{?${v}\\}?(?![A-Za-z0-9_])`);
    if (!runs.some((r) => /rev-parse\s+HEAD/.test(r) && ref.test(r)))
      problems.push(`${dockerfile}: no RUN compares \`git rev-parse HEAD\` with \${${v}}`);
  }
  return problems;
}

describe('Sprint 1 hardening: build inputs', () => {
  it('M1: `.dockerignore` excludes nested env files but keeps `.env.example`', () => {
    const patterns = dockerignorePatterns();
    // Self-check the evaluator so a broken matcher can't make the test vacuous.
    expect(dockerignored(['**/.env', '!**/.env.example'], 'a/b/.env')).toBe(true);
    expect(dockerignored(['**/.env.*', '!**/.env.example'], 'a/.env.example')).toBe(false);
    expect(dockerignored(['.env'], 'apps/api/.env')).toBe(false);
    for (const f of [
      '.env',
      '.env.local',
      'apps/api/.env',
      'apps/api/.env.production',
      'apps/web/.env.local',
      'packages/config/.env',
      'infra/x/.env.dev',
    ]) {
      expect(dockerignored(patterns, f), `${f} would be sent to the build context`).toBe(true);
    }
    for (const f of ['.env.example', 'apps/api/.env.example'])
      expect(dockerignored(patterns, f), `${f} must stay in the context`).toBe(false);
    expect(patterns).toEqual(expect.arrayContaining(['**/.env', '**/.env.*', '!**/.env.example']));
  });

  it('M2: the FreeSWITCH Dockerfile pins and verifies a commit for freeswitch, sofia-sip, spandsp and libks', () => {
    expect(
      commitPinProblems('infra/freeswitch/Dockerfile', ['FREESWITCH_COMMIT', 'SOFIA_SIP_COMMIT', 'SPANDSP_COMMIT', 'LIBKS_COMMIT']),
    ).toEqual([]);
  });

  it('M2: the rtpengine Dockerfile pins and verifies its source commit', () => {
    expect(commitPinProblems('infra/rtpengine/Dockerfile', ['RTPENGINE_COMMIT'])).toEqual([]);
  });
});

describe('Sprint 1 hardening: runtime config', () => {
  it('M3 / L-j: base `esl_allowed` allows loopback only (127.0.0.0/8, ::1), with dev gateway in dev override', () => {
    const xml = readRepoFile('infra', 'freeswitch', 'conf', 'autoload_configs', 'acl.conf.xml');
    const list = /<list\s+name="esl_allowed"([^>]*)>([\s\S]*?)<\/list>/.exec(xml);
    expect(list, 'esl_allowed list missing').toBeTruthy();
    expect(list![1]).toMatch(/default="deny"/);
    const nodes = [...list![2]!.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<node\s+([^>]*)\/?>/g)].map((m) => m[1]!);
    const allows = nodes.map((n) => {
      expect(n, `non-allow node in esl_allowed: ${n}`).toMatch(/type="allow"/);
      return /cidr="([^"]+)"/.exec(n)?.[1] ?? `<no cidr: ${n}>`;
    });
    const norm = (c: string) => (c === '::1' ? '::1/128' : c);
    expect(allows.map(norm).sort()).toEqual(['127.0.0.0/8', '::1/128'].sort());
    expect(list![2]).toMatch(/<X-PRE-PROCESS\s+cmd="include"\s+data="esl_acl\.d\/\*\.xml"\s*\/>/);
  });

  it('L8: `01-roles.sh` revokes CONNECT on `postgres` and `template1` from PUBLIC', () => {
    const sql = readRepoFile('infra', 'postgres', 'init', '01-roles.sh');
    const revokes = [...sql.matchAll(/REVOKE\s+(?:CONNECT|ALL(?:\s+PRIVILEGES)?)\s+ON\s+DATABASE\s+([^;]+?)\s+FROM\s+PUBLIC/gi)].flatMap(
      (m) => m[1]!.split(',').map((d) => d.trim().replace(/"/g, '')),
    );
    expect(revokes).toEqual(expect.arrayContaining(['postgres', 'template1']));
  });

  it('CI: infra-smoke runs the base compose file only (COMPOSE_FILE=compose.yaml)', () => {
    interface Job {
      env?: Record<string, string>;
      steps?: Array<{ run?: string; env?: Record<string, string> }>;
    }
    const wf = readRepoYaml<{ env?: Record<string, string>; jobs?: Record<string, Job> }>('.github', 'workflows', 'ci.yml');
    const job = wf.jobs?.['infra-smoke'];
    expect(job, 'infra-smoke job missing').toBeTruthy();
    // Process env must carry COMPOSE_FILE=compose.yaml so every `docker compose` call AND the smoke tests' own
    // `compose up` run base-only (process env beats .env). Accepted: job/workflow `env:`, or a step that appends
    // it to $GITHUB_ENV after any .env export (last write wins), with no later step re-setting it.
    const steps = job!.steps ?? [];
    const runs = steps.map((s) => s.run ?? '');
    const declared = job!.env?.['COMPOSE_FILE'] ?? wf.env?.['COMPOSE_FILE'];
    let viaGithubEnv: string | undefined;
    for (const r of runs) {
      for (const line of r.split(/\r?\n/)) {
        if (/>>\s*"?\$GITHUB_ENV"?/.test(line) && /\bCOMPOSE_FILE=/.test(line)) viaGithubEnv = /COMPOSE_FILE=([^"'\s]*)/.exec(line)?.[1];
        // A later generic export of .env lines would overwrite it again.
        else if (viaGithubEnv !== undefined && /done\s*<\s*\.env/.test(line)) viaGithubEnv = '<overwritten by a later .env export>';
      }
    }
    expect(viaGithubEnv ?? declared, 'infra-smoke must pin COMPOSE_FILE=compose.yaml (base only)').toBe('compose.yaml');
    expect(runs.join('\n')).not.toContain('compose.dev.yaml');
  });

  it('CI: turbo passes COMPOSE_FILE / COMPOSE_PATH_SEPARATOR through to `test:smoke` (strict env mode would strip them)', () => {
    const turbo = JSON.parse(readRepoFile('turbo.json')) as {
      envMode?: string;
      tasks?: Record<string, { passThroughEnv?: string[]; env?: string[] }>;
    };
    if (turbo.envMode === 'loose') return;
    const task = turbo.tasks?.['test:smoke'] ?? turbo.tasks?.['//#test:smoke'];
    const allowed = [...(task?.passThroughEnv ?? []), ...(task?.env ?? [])];
    // Without it, the smoke suite's own `compose up` reads COMPOSE_FILE from .env (base + dev) and re-publishes ports.
    expect(allowed).toEqual(expect.arrayContaining(['CI', 'COMPOSE_FILE', 'COMPOSE_PATH_SEPARATOR']));
  });
});
