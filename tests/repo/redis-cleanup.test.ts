// Test code must never delete revocation cutoffs by pattern. The int, smoke and E2E suites share one dev Redis; the
// smoke suite writes random `revoked:devtest-NNNNNN` keys and asserts on them (F5), so a `revoked:` SCAN/KEYS/--pattern
// DEL in another suite wipes them and fails those tests at random. Delete the exact keys a test created instead
// (apps/api/test/helpers/redis-keys.ts, tests/e2e/support/stack.ts flushTestRevocations).
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fromRoot, readRepoFile, walkFiles } from '../helpers/repo.js';

const SELF = 'tests/repo/redis-cleanup.test.ts';
const CODE_EXT = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;

/** Test-code roots (relative to the repo root). */
const ROOTS = [['apps', 'api', 'test'], ['apps', 'web', 'test'], ['tests']] as const;

function testFiles(): Array<{ rel: string; text: string }> {
  return ROOTS.flatMap((r) => walkFiles(fromRoot(...r)))
    .filter((f) => CODE_EXT.test(f))
    .map((f) => path.relative(fromRoot(), f).split(path.sep).join('/'))
    .filter((rel) => rel !== SELF)
    .map((rel) => ({ rel, text: readRepoFile(...rel.split('/')) }));
}

/** Source without comments; backslash escapes neutralized (a regex like `/~revoked:\*`/ is an ACL check, not a glob). */
function codeOnly(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
    .replace(/\\./g, '_');
}

/** `revoked:` followed (within one string token) by a glob metacharacter: `*`, `?` or `[`. */
const REVOKED_GLOB = /revoked:[^'"`\s]*?[*?[]/g;

export function revocationGlobs(text: string): string[] {
  return [...codeOnly(text).matchAll(REVOKED_GLOB)].map((m) => m[0]);
}

describe('no wildcard DEL of revocation keys in test code', () => {
  it('detector: flags every pattern shape, and not exact keys or ACL regexes (positive/negative controls)', () => {
    const bad = [
      `for (const p of ['rl:*', 'revoked:devtest-*']) {}`,
      `redis.scan(c, 'MATCH', "revoked:*")`,
      "await redis(`${RCLI} --scan --pattern 'revoked:dev*' | xargs DEL`)",
      'const k = `revoked:${slug}-*`;',
      `redis.keys('revoked:devtest-100?')`,
      `redis.keys('revoked:[a-z]*')`,
    ];
    for (const s of bad) expect(revocationGlobs(s), s).not.toEqual([]);
    const ok = [
      `await redis.get('revoked:devtest-1001')`,
      'await redisApi([`DEL`, `revoked:${user}`])',
      `expect(sh).toMatch(/resetkeys ~revoked:\\* resetchannels/)`,
      `// comment: we used to SCAN 'revoked:devtest-*' here`,
      `/* old: 'revoked:dev*' */ redis.del('revoked:devother-1002')`,
    ];
    for (const s of ok) expect(revocationGlobs(s), s).toEqual([]);
  });

  it('apps/api/test, apps/web/test and tests/ contain no `revoked:` SCAN/KEYS/--pattern glob', () => {
    const files = testFiles();
    // Sanity: the walk sees the suites that used to do it.
    for (const must of [
      'apps/api/test/int/auth.int.test.ts',
      'apps/api/test/int/realtime.int.test.ts',
      'apps/api/test/int/telephony-credentials.int.test.ts',
      'tests/e2e/support/stack.ts',
    ]) {
      expect(
        files.some((f) => f.rel === must),
        must,
      ).toBe(true);
    }
    const hits = files.flatMap((f) => revocationGlobs(f.text).map((g) => `${f.rel}: ${g}`));
    expect(hits).toEqual([]);
  });

  it('the shared cleanups delete exact keys: int helper refuses a revoked: pattern, E2E lists every dev-seed AoR', () => {
    const helper = readRepoFile('apps', 'api', 'test', 'helpers', 'redis-keys.ts');
    expect(helper).toMatch(/startsWith\('revoked:'\)\)\s*throw/);
    expect(helper).toMatch(/AUTH_FIXTURE_REVOCATION_KEYS/);
    for (const f of ['auth.int.test.ts', 'realtime.int.test.ts', 'telephony-credentials.int.test.ts']) {
      expect(readRepoFile('apps', 'api', 'test', 'int', f), f).toMatch(/clearFixtureRedisKeys/);
    }
    const stack = readRepoFile('tests', 'e2e', 'support', 'stack.ts');
    const app = readRepoFile('tests', 'e2e', 'support', 'app.ts');
    const aors = /FIXTURE_AORS\s*=\s*\[([^\]]+)\]/.exec(app)?.[1]?.match(/'[^']+'/g) ?? [];
    expect(aors.length).toBeGreaterThan(0);
    const keysLine = /E2E_REVOCATION_KEYS\s*=\s*\[([^\]]+)\]/.exec(stack)?.[1] ?? '';
    for (const a of aors) expect(keysLine, `flushTestRevocations covers ${a}`).toContain(a);
  });
});
