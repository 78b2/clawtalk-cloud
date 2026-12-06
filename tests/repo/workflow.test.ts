// Spec 19 §8 1.6 CI (U) — .github/workflows/ci.yml
import { describe, expect, it } from 'vitest';
import { readRepoYaml } from '../helpers/repo.js';

interface Step {
  uses?: string;
  run?: string;
}
interface Job {
  uses?: string;
  steps?: Step[];
  permissions?: string | Record<string, string>;
}
interface Workflow {
  on?: Record<string, unknown> | string | string[];
  permissions?: string | Record<string, string>;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean | string } | string;
  jobs?: Record<string, Job>;
}

const wf = (): Workflow => readRepoYaml<Workflow>('.github', 'workflows', 'ci.yml');

function triggers(w: Workflow): Record<string, unknown> {
  const on = w.on;
  if (typeof on === 'string') return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map((t) => [t, null]));
  return on ?? {};
}

describe('1.6 CI workflow', () => {
  it('triggers on `pull_request` and on push to `main`', () => {
    const on = triggers(wf());
    expect(Object.keys(on)).toContain('pull_request');
    const push = on['push'] as { branches?: string[] } | null | undefined;
    expect(push?.branches, 'push must be limited to branches incl. main').toContain('main');
  });

  it('also runs nightly on a `schedule`', () => {
    const on = triggers(wf());
    const schedule = on['schedule'] as Array<{ cron?: string }> | undefined;
    expect(Array.isArray(schedule) && schedule.some((s) => typeof s.cron === 'string')).toBe(true);
  });

  it('the jobs lint, typecheck, unit, integration and docker-build exist', () => {
    const jobs = Object.keys(wf().jobs ?? {});
    for (const j of ['lint', 'typecheck', 'unit', 'integration', 'docker-build']) expect(jobs, j).toContain(j);
  });

  it('`permissions: contents: read`', () => {
    const w = wf();
    expect(w.permissions).toEqual({ contents: 'read' });
    // No job may widen it to write access.
    const writes: string[] = [];
    for (const [name, job] of Object.entries(w.jobs ?? {})) {
      const p = job.permissions;
      if (p === 'write-all') writes.push(`${name}: write-all`);
      else if (p && typeof p === 'object') {
        for (const [scope, level] of Object.entries(p)) if (level === 'write') writes.push(`${name}: ${scope}: write`);
      }
    }
    expect(writes).toEqual([]);
  });

  it('concurrency cancels in-progress runs on the same ref', () => {
    const c = wf().concurrency;
    expect(typeof c === 'object' && c !== null).toBe(true);
    const obj = c as { group?: string; 'cancel-in-progress'?: boolean | string };
    expect(String(obj['cancel-in-progress'])).toBe('true');
    expect(obj.group ?? '').toMatch(/github\.ref/);
  });

  it('every `uses:` is pinned to a 40-character SHA', () => {
    const uses: string[] = [];
    for (const job of Object.values(wf().jobs ?? {})) {
      if (job.uses) uses.push(job.uses);
      for (const step of job.steps ?? []) if (step.uses) uses.push(step.uses);
    }
    expect(uses.length, 'workflow has no `uses:` at all').toBeGreaterThan(0);
    const unpinned = uses.filter((u) => {
      if (u.startsWith('./')) return false; // local action in this repo
      if (u.startsWith('docker://')) return !/@sha256:[0-9a-f]{64}$/.test(u);
      return !/^[^@\s]+@[0-9a-f]{40}$/.test(u);
    });
    expect(unpinned).toEqual([]);
  });
});
