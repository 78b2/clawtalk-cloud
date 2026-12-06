// Static guards for the stack-backed suites (smoke + E2E) running safely: one central probe-IP registry with no
// duplicates and no collisions, no inline probe IPs, serial files within a run, and the cross-process stack lock
// wired into both runners. Behaviour of the lock itself: stack-lock.test.ts.
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readCompose, serviceIpv4, serviceNetworks } from '../helpers/compose.js';
import { GATEWAY_IPS, PROBE_BAND, PROBE_IPS, PROBE_LABEL, SERVICE_IPS, SUBNETS, TARGET_IPS, type ProbeSlot } from '../helpers/probe-ips.js';
import { fromRoot, readRepoFile, readRepoJson, walkFiles } from '../helpers/repo.js';

const slots = Object.entries(PROBE_IPS) as Array<[string, ProbeSlot]>;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function ipToInt(ip: string): number {
  const m = IPV4.exec(ip);
  if (!m) throw new Error(`not an IPv4 address: ${ip}`);
  return m.slice(1).reduce((acc, o) => acc * 256 + Number(o), 0);
}
function inSubnet(ip: string, cidr: string): boolean {
  const [base, bits] = cidr.split('/');
  const mask = bits === '0' ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0;
  return (ipToInt(ip) & mask) >>> 0 === (ipToInt(base!) & mask) >>> 0;
}

/** `{ ip: service@network }` for every `ipv4_address` in compose.yaml. */
function composeServiceIps(): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, svc] of Object.entries(readCompose().services)) {
    for (const net of serviceNetworks(svc)) {
      const ip = serviceIpv4(svc, net);
      if (ip) out.set(ip, `${name}@${net}`);
    }
  }
  return out;
}

/** Stack-suite source files (smoke + E2E), relative to tests/ with forward slashes. */
function suiteFiles(): Array<{ rel: string; text: string }> {
  const files = [...walkFiles(fromRoot('tests', 'smoke')), ...walkFiles(fromRoot('tests', 'e2e'))].filter((f) =>
    /\.(ts|mts|mjs|js)$/.test(f),
  );
  return files.map((f) => ({
    rel: path.relative(fromRoot('tests'), f).split(path.sep).join('/'),
    text: readRepoFile(path.relative(fromRoot(), f)),
  }));
}

/** Source without comments and without `it/test/describe` titles (titles may quote IPs as documentation). */
function codeOnly(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
    .replace(/\b(?:it|test|describe)(?:\.\w+)*\(\s*(['"`])(?:\\.|(?!\1)[\s\S])*?\1/g, 'TITLE(');
}

describe('probe-IP registry (helpers/probe-ips.ts)', () => {
  it('SUBNETS and SERVICE_IPS mirror compose.yaml exactly', () => {
    const { networks } = readCompose();
    for (const [net, cidr] of Object.entries(SUBNETS)) {
      expect(
        networks?.[net]?.ipam?.config?.map((c) => c.subnet),
        `network ${net}`,
      ).toContain(cidr);
    }
    expect([...composeServiceIps().keys()].sort()).toEqual(Object.values(SERVICE_IPS).sort());
  });

  it('covers the known service IPs (10.0.10.10/.11/.20/.40, 10.0.20.10/.20/.30)', () => {
    const svc = new Set<string>(Object.values(SERVICE_IPS));
    for (const ip of ['10.0.10.10', '10.0.10.11', '10.0.10.20', '10.0.10.40', '10.0.20.10', '10.0.20.20', '10.0.20.30']) {
      expect(svc.has(ip), ip).toBe(true);
    }
  });

  it('has no duplicate probe IPs', () => {
    const seen = new Map<string, string>();
    const dupes: string[] = [];
    for (const [name, s] of slots) {
      if (seen.has(s.ip)) dupes.push(`${s.ip}: ${seen.get(s.ip)} and ${name}`);
      seen.set(s.ip, name);
    }
    expect(dupes).toEqual([]);
  });

  it('no probe IP collides with a service, gateway or target IP', () => {
    const reserved = new Map<string, string>();
    for (const [ip, who] of composeServiceIps()) reserved.set(ip, `service ${who}`);
    for (const [k, ip] of Object.entries(SERVICE_IPS)) reserved.set(ip, `SERVICE_IPS.${k}`);
    for (const [k, ip] of Object.entries(GATEWAY_IPS)) reserved.set(ip, `gateway ${k}`);
    for (const [k, ip] of Object.entries(TARGET_IPS)) reserved.set(ip, `TARGET_IPS.${k}`);
    const hits = slots.filter(([, s]) => reserved.has(s.ip)).map(([n, s]) => `${n} ${s.ip} = ${reserved.get(s.ip)}`);
    expect(hits).toEqual([]);
  });

  it('every probe IP is inside its network subnet and in the probe band (clear of Docker dynamic allocation)', () => {
    const bad: string[] = [];
    for (const [name, s] of slots) {
      if (!IPV4.test(s.ip)) {
        bad.push(`${name}: ${s.ip} is not IPv4`);
        continue;
      }
      if (!inSubnet(s.ip, SUBNETS[s.network])) bad.push(`${name}: ${s.ip} not in ${s.network} ${SUBNETS[s.network]}`);
      const host = Number(s.ip.split('.')[3]);
      if (host < PROBE_BAND.min || host > PROBE_BAND.max)
        bad.push(`${name}: .${host} outside probe band .${PROBE_BAND.min}-.${PROBE_BAND.max}`);
    }
    expect(bad).toEqual([]);
  });

  it('every slot is used by its owner file, and only by it', () => {
    const files = suiteFiles();
    const problems: string[] = [];
    for (const [name, s] of slots) {
      const users = files.filter((f) => new RegExp(`\\bPROBE_IPS\\.${name}\\b`).test(f.text)).map((f) => f.rel);
      if (!users.includes(s.owner)) problems.push(`${name}: owner ${s.owner} does not use it`);
      for (const u of users) if (u !== s.owner) problems.push(`${name}: used by ${u}, but owned by ${s.owner}`);
    }
    for (const f of files) {
      for (const m of f.text.matchAll(/\bPROBE_IPS\.(\w+)/g)) {
        if (!(m[1]! in PROBE_IPS)) problems.push(`${f.rel}: unknown slot PROBE_IPS.${m[1]}`);
      }
    }
    expect(problems).toEqual([]);
  });
});

describe('stack suites declare no IPs of their own', () => {
  it('no inline probe placement (`ip: "..."` / `--ip`) in tests/smoke or tests/e2e', () => {
    const bad: string[] = [];
    for (const f of suiteFiles()) {
      const code = codeOnly(f.text);
      if (/\bip\s*:\s*['"`]/.test(code)) bad.push(`${f.rel}: inline \`ip: '...'\``);
      if (/['"`]--ip['"`]/.test(code)) bad.push(`${f.rel}: own \`--ip\` docker arg (use probe() from helpers/stack.ts)`);
    }
    expect(bad).toEqual([]);
  });

  it('no 10.x IPv4 literals in suite code (comments and test titles excepted); use helpers/probe-ips.ts', () => {
    const bad: string[] = [];
    for (const f of suiteFiles()) {
      const code = codeOnly(f.text);
      for (const m of code.matchAll(/\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g)) {
        const line = code.slice(0, m.index).split('\n').length;
        bad.push(`${f.rel}:~${line} ${m[0]}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('probe containers carry the reaping label and only helpers/stack.ts passes `--ip`', () => {
    const stack = readRepoFile('tests', 'helpers', 'stack.ts');
    expect(stack).toMatch(/'--label',\s*`\$\{PROBE_LABEL\}=1`/);
    expect(stack).toMatch(/'--ip'/);
    expect(PROBE_LABEL).toBe('azidtalk.test-probe');
  });
});

describe('serial execution and the cross-process stack lock are wired in', () => {
  type Project = { test?: { name?: string; fileParallelism?: boolean; globalSetup?: string | string[]; include?: string[] } };
  const projects = async (): Promise<Project[]> => {
    const mod = (await import('../vitest.config.js')) as { default: { test?: { projects?: Project[] } } };
    return mod.default.test?.projects ?? [];
  };

  it('vitest `smoke` project: fileParallelism false (files stay serial within a run)', async () => {
    const smoke = (await projects()).find((p) => p.test?.name === 'smoke');
    expect(smoke, 'smoke project').toBeDefined();
    expect(smoke!.test!.fileParallelism).toBe(false);
  });

  it('vitest `smoke` project: globalSetup takes the stack lock; `unit` does not', async () => {
    const all = await projects();
    const gs = (p?: Project) => [p?.test?.globalSetup ?? []].flat();
    expect(gs(all.find((p) => p.test?.name === 'smoke'))).toContain('./helpers/smoke-global-setup.ts');
    expect(gs(all.find((p) => p.test?.name === 'unit'))).toEqual([]);
    expect(readRepoFile('tests', 'helpers', 'smoke-global-setup.ts')).toMatch(/acquireSuiteLock\(/);
  });

  it('Playwright: one worker, not fully parallel, globalSetup acquires and globalTeardown releases the lock', () => {
    const cfg = readRepoFile('tests', 'playwright.config.ts');
    expect(cfg).toMatch(/^\s*workers:\s*1,/m);
    expect(cfg).toMatch(/^\s*fullyParallel:\s*false,/m);
    expect(cfg).toMatch(/globalSetup:\s*'\.\/e2e\/support\/global-setup\.ts'/);
    expect(cfg).toMatch(/globalTeardown:\s*'\.\/e2e\/support\/global-teardown\.ts'/);
    expect(readRepoFile('tests', 'e2e', 'support', 'global-setup.ts')).toMatch(/acquireSuiteLock\(/);
    expect(readRepoFile('tests', 'e2e', 'support', 'global-teardown.ts')).toMatch(/releaseByToken\(/);
  });

  // The API int project shares one azidtalk_test DB, the dev Redis and (L6) superuser role grants with every other
  // run: it takes the same lock (re-entrant through AZID_STACK_LOCK_TOKEN, handled inside acquireStackLock).
  it('API vitest `int` project: globalSetup takes the stack lock and sweeps stray L6 probe roles; `unit` does not', () => {
    const cfg = readRepoFile('apps', 'api', 'vitest.config.ts');
    const block = (name: string) => {
      const i = cfg.indexOf(`name: '${name}'`);
      expect(i, `project ${name}`).toBeGreaterThan(-1);
      const end = cfg.indexOf('name:', i + 1);
      return cfg.slice(i, end === -1 ? undefined : end);
    };
    expect(block('int')).toMatch(/globalSetup:\s*\[\s*'\.\/test\/int\/global-setup\.ts'\s*\]/);
    expect(block('int')).toMatch(/fileParallelism:\s*false/);
    expect(block('unit')).not.toMatch(/globalSetup/);
    const gs = readRepoFile('apps', 'api', 'test', 'int', 'global-setup.ts');
    expect(gs).toMatch(/acquireSuiteLock\('vitest api int'\)/);
    expect(gs).toMatch(/sweepL6ProbeRoles\(\)/);
    expect(gs).toMatch(/lock\.release\(\)/);
    // The global setup file itself is not picked up as a test file.
    expect(block('int')).toMatch(/include:\s*\['test\/int\/\*\*\/\*\.test\.ts'\]/);
    // The L6 test: always revoke + drop in `finally`, an exit guard while a probe is live.
    const boot = readRepoFile('apps', 'api', 'test', 'int', 'bootstrap.int.test.ts');
    expect(boot).toMatch(/guardL6ProbeOnExit\(\)/);
    expect(boot).toMatch(/finally \{[\s\S]*?REVOKE \$\{granted\} FROM azid_app[\s\S]*?DROP ROLE IF EXISTS[\s\S]*?sweepL6ProbeRoles\(\)/);
  });

  it('`test:e2e` holds the lock before Playwright starts its webServers (with-stack-lock.mjs wrapper)', () => {
    const pkg = readRepoJson<{ scripts: Record<string, string> }>('tests', 'package.json');
    expect(pkg.scripts['test:e2e']).toBe('node e2e/support/with-stack-lock.mjs test');
    expect(pkg.scripts['test:smoke']).toBe('vitest run --project smoke');
    const wrapper = readRepoFile('tests', 'e2e', 'support', 'with-stack-lock.mjs');
    expect(wrapper).toMatch(/acquireStackLock\(/);
    expect(wrapper).toMatch(/\[TOKEN_ENV\]:\s*lock\.token/);
  });
});
