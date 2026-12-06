// Spec 21 §11.1 & §11.4 — Sprint 3 static repo guardrails (U).
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readComposeDev } from '../helpers/compose.js';
import { fromRoot, readRepoFile, readRepoJson, readRepoYaml, repoFileExists, walkFiles } from '../helpers/repo.js';

const rel = (abs: string) => path.relative(fromRoot(), abs).split(path.sep).join('/');
const stripComments = (txt: string) => txt.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

const apiSrcFiles = () => walkFiles(fromRoot('apps', 'api', 'src')).filter((f) => /\.(ts|js)$/.test(f) && !f.includes('/generated/'));
const webSrcFiles = () => walkFiles(fromRoot('apps', 'web', 'src')).filter((f) => /\.(ts|tsx|js|jsx)$/.test(f));

describe('3 Repo static guardrails (§11.1)', () => {
  it('`withTenant(` appears only in the allow-listed API files', () => {
    const allowed = [
      /^apps\/api\/src\/database\//,
      /^apps\/api\/src\/modules\/auth\//,
      /^apps\/api\/src\/modules\/telephony\/dev\//,
      /^apps\/api\/src\/modules\/telephony\/esl\//,
      /^apps\/api\/src\/modules\/calls\//,
      /^apps\/api\/src\/modules\/realtime\//,
      // Sprint 5: an inbound call has no JWT; its tenant comes from the DID lookup only.
      /^apps\/api\/src\/modules\/routing\/flow-executor\.service\.ts$/,
      // Sprints 7-11 workers and ingest paths. None of them reads a tenant id from request input: the tenant comes from
      // a verified source (a verified DID or channel, a verified provider signature, an authorized automation or
      // dispatch row, or the call executor's own verified tenant). Controllers in these modules must use
      // forCurrentTenant(). Reviewed in the Sprint 11 security pass; see note 34.
      /^apps\/api\/src\/modules\/billing\/(billing|invoice|rating)\.service\.ts$/,
      /^apps\/api\/src\/modules\/campaigns\/dnc\.service\.ts$/,
      /^apps\/api\/src\/modules\/dialer\/dialer-(directory|roster)\.ts$/,
      /^apps\/api\/src\/modules\/messaging\/(messaging\.service|message-dispatcher)\.ts$/,
      /^apps\/api\/src\/modules\/webhooks\/(allowed-hosts|automation-dispatcher\.service)\.ts$/,
      /^apps\/api\/src\/modules\/telephony\/dev\/dev-telephony\.controller\.ts$/,
      // Sprint 12 workers: the tenant list comes from outbox_tenant_ids() (SECURITY DEFINER) and every read is bound to one tenant.
      /^apps\/api\/src\/common\/observability\/observability\.collectors\.ts$/,
      /^apps\/api\/src\/modules\/messaging\/queued-recovery\.ts$/,
    ];
    const hits: string[] = [];
    for (const f of apiSrcFiles()) {
      const r = rel(f);
      const txt = stripComments(readRepoFile(r));
      if (/\bwithTenant\s*\(/.test(txt) && !allowed.some((re) => re.test(r))) hits.push(r);
    }
    expect(hits).toEqual([]);
  });

  it('`TenantContext` `.bind(` is called only in `auth.guard.ts` and `realtime.gateway.ts`', () => {
    const allowed = new Set([
      'apps/api/src/common/tenant-context/tenant-context.ts',
      'apps/api/src/modules/auth/auth.guard.ts',
      'apps/api/src/modules/realtime/realtime.gateway.ts',
    ]);
    const hits: string[] = [];
    let guardOrGatewayCount = 0;
    for (const f of apiSrcFiles()) {
      const r = rel(f);
      const txt = readRepoFile(r);
      // Match `.bind(` on a tenantContext identifier or TenantContext method call (exclude Function.prototype.bind).
      if (/tenantContext\s*\.\s*bind\s*\(/i.test(txt)) {
        if (!allowed.has(r)) hits.push(r);
        else if (r !== 'apps/api/src/common/tenant-context/tenant-context.ts') guardOrGatewayCount++;
      }
    }
    expect(hits).toEqual([]);
    expect(guardOrGatewayCount, 'auth.guard.ts and realtime.gateway.ts must call tenantContext.bind(...)').toBeGreaterThanOrEqual(2);
  });

  it('no `x-tenant-id` or `headers[...tenant` anywhere in `apps/`', () => {
    const hits: string[] = [];
    for (const f of [...apiSrcFiles(), ...webSrcFiles()]) {
      const r = rel(f);
      const txt = readRepoFile(r);
      if (/x-tenant-id/i.test(txt) || /headers\s*\[[^\]]*tenant/i.test(txt)) hits.push(r);
    }
    expect(hits).toEqual([]);
  });

  it('no `cors: { origin: "*"` or wildcard CORS anywhere in `apps/`', () => {
    const hits: string[] = [];
    for (const f of [...apiSrcFiles(), ...webSrcFiles()]) {
      const r = rel(f);
      const txt = readRepoFile(r);
      if (/origin\s*:\s*['"]\*['"]/.test(txt) || /cors\s*:\s*true\b/.test(txt)) hits.push(r);
    }
    expect(hits).toEqual([]);
  });

  it('no `variable_sip_h_` read in `apps/api/src/modules/telephony/esl/`', () => {
    const eslDir = fromRoot('apps', 'api', 'src', 'modules', 'telephony', 'esl');
    expect(existsSync(eslDir), 'esl directory missing').toBe(true);
    const files = walkFiles(eslDir).filter((f) => /\.(ts|js)$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    const hits: string[] = [];
    for (const f of files) {
      const r = rel(f);
      if (/variable_sip_h_/i.test(readRepoFile(r))) hits.push(r);
    }
    expect(hits).toEqual([]);
  });

  it('every `NO FORCE ROW LEVEL SECURITY` in migrations has a matching `FORCE ROW LEVEL SECURITY` on the same table in the same file', () => {
    const migDir = fromRoot('apps', 'api', 'prisma', 'migrations');
    const sqlFiles = walkFiles(migDir).filter((f) => f.endsWith('.sql'));
    expect(sqlFiles.length).toBeGreaterThan(0);
    const problems: string[] = [];
    for (const f of sqlFiles) {
      const r = rel(f);
      const sql = readRepoFile(r);
      const noForce = [...sql.matchAll(/ALTER\s+TABLE\s+(?:public\.)?"?([a-z0-9_]+)"?\s+NO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/gi)].map((m) =>
        m[1]!.toLowerCase(),
      );
      for (const tbl of noForce) {
        const re = new RegExp(`ALTER\\s+TABLE\\s+(?:public\\.)?"?${tbl}"?\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i');
        if (!re.test(sql)) problems.push(`${r}: ${tbl} has NO FORCE without matching FORCE`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('Kamailio route units and smoke files match in both directions (§7)', () => {
    const expectedUnits = ['reqinit.cfg', 'auth.cfg', 'routing.cfg', 'dialog.cfg', 'media.cfg', 'ws.cfg'];
    const routesDir = fromRoot('infra', 'kamailio', 'routes');
    expect(existsSync(routesDir), 'infra/kamailio/routes missing (WP6)').toBe(true);
    const actualUnits = readdirSync(routesDir)
      .filter((f) => f.endsWith('.cfg'))
      .sort();
    expect(actualUnits).toEqual([...expectedUnits].sort());

    const cfg = readRepoFile('infra', 'kamailio', 'kamailio.cfg');
    for (const u of expectedUnits) {
      expect(cfg).toContain(`#!include_file "routes/${u}"`);
    }

    const smokeDir = fromRoot('tests', 'smoke');
    const smokeFiles = new Map(
      readdirSync(smokeDir)
        .filter((f) => f.endsWith('.smoke.test.ts'))
        .map((f) => [`tests/smoke/${f}`, readRepoFile('tests', 'smoke', f)]),
    );

    for (const u of expectedUnits) {
      const header = readRepoFile('infra', 'kamailio', 'routes', u).split(/\r?\n/).slice(0, 12).join('\n');
      const referencedSmoke = [...header.matchAll(/tests\/smoke\/[a-z0-9-]+\.smoke\.test\.ts/g)].map((m) => m[0]);
      expect(referencedSmoke.length, `${u}: header must name its smoke file(s)`).toBeGreaterThan(0);
      for (const sf of referencedSmoke) {
        const content = smokeFiles.get(sf);
        expect(content, `${u} references missing smoke file ${sf}`).toBeDefined();
        expect(content, `${sf} must reference routes/${u} in its header`).toContain(`routes/${u}`);
      }
    }
  });

  // §10: `credentials:'include'` only for `/auth/*`; everything else is bearer (D11), so the refresh cookie (Path=/auth)
  // is never sent elsewhere by our own code.
  it("web: `credentials: 'include'` is used only on `/auth/*` fetches", () => {
    const problems: string[] = [];
    let includeCount = 0;
    for (const f of webSrcFiles()) {
      const r = rel(f);
      const src = stripComments(readRepoFile(r));
      for (const m of src.matchAll(/credentials\s*:\s*['"]include['"]/g)) {
        includeCount++;
        // The fetch call that owns this init object starts at the nearest `fetch` before the match.
        const before = src.slice(0, m.index);
        const callStart = Math.max(before.lastIndexOf('fetch('), before.lastIndexOf('fetchImpl('));
        const call = callStart === -1 ? '' : before.slice(callStart);
        if (!/\/auth\/(login|refresh|logout)\b/.test(call)) problems.push(`${r}@${m.index}: credentials include outside /auth/*`);
      }
    }
    expect(problems).toEqual([]);
    // Non-vacuous: login, refresh and logout do send the cookie.
    expect(includeCount).toBeGreaterThanOrEqual(3);
  });

  it('L-j: base `acl.conf.xml` and `esl_acl.d/*.xml` have no `10.0.10.1`; `esl-acl-dev.xml` has it and `compose.dev.yaml` mounts it', () => {
    const gwRe = /\b10\.0\.10\.1(?!\d)/;
    const baseAcl = readRepoFile('infra', 'freeswitch', 'conf', 'autoload_configs', 'acl.conf.xml');
    expect(baseAcl).not.toMatch(gwRe);
    const baseInclude = readRepoFile('infra', 'freeswitch', 'conf', 'autoload_configs', 'esl_acl.d', 'dev.xml');
    expect(baseInclude).not.toMatch(gwRe);
    expect(baseInclude.trim()).toBe('<include>\n</include>');
    const devAcl = readRepoFile('infra', 'freeswitch', 'dev', 'esl-acl-dev.xml');
    expect(devAcl).toContain('10.0.10.1/32');
    const fsDevVols = readComposeDev().services?.['freeswitch']?.volumes ?? [];
    expect(fsDevVols).toContain('./infra/freeswitch/dev/esl-acl-dev.xml:/etc/freeswitch/autoload_configs/esl_acl.d/dev.xml:ro');
  });

  it('D3: Redis ACL has `+get +ping` and no `+exists`', () => {
    const sh = readRepoFile('infra', 'redis', 'entrypoint.sh');
    expect(sh).toMatch(/\+get\b/);
    expect(sh).toMatch(/\+ping\b/);
    expect(sh).not.toMatch(/\+exists\b/);
  });

  it('D4: Kamailio `max_expires` is 300', () => {
    const cfg = readRepoFile('infra', 'kamailio', 'kamailio.cfg');
    expect(cfg).toMatch(/modparam\(\s*"registrar"\s*,\s*"max_expires"\s*,\s*300\s*\)/);
  });

  it('D28: `dev-phone.ts` is absent, `softphone.ts` is present, and there is exactly one `new UserAgent(` in `apps/web/src/`', () => {
    expect(repoFileExists('apps', 'web', 'src', 'lib', 'sip', 'dev-phone.ts')).toBe(false);
    expect(repoFileExists('apps', 'web', 'src', 'lib', 'sip', 'softphone.ts')).toBe(true);
    let uaCount = 0;
    for (const f of webSrcFiles()) {
      const matches = readRepoFile(rel(f)).match(/\bnew\s+UserAgent\s*\(/g);
      if (matches) uaCount += matches.length;
    }
    expect(uaCount).toBe(1);
  });

  it('D19: `modesl` does not appear anywhere in manifests, lockfile, or `apps/`', () => {
    const lock = readRepoFile('pnpm-lock.yaml');
    expect(lock).not.toMatch(/\bmodesl\b/i);
    for (const pkg of ['package.json', 'apps/api/package.json', 'apps/web/package.json', 'tests/package.json']) {
      expect(readRepoFile(pkg)).not.toMatch(/\bmodesl\b/i);
    }
    for (const f of [...apiSrcFiles(), ...webSrcFiles()]) {
      expect(readRepoFile(rel(f)), rel(f)).not.toMatch(/\bmodesl\b/i);
    }
  });

  it('L-f: `apps/web/Dockerfile` clears `NEXT_PUBLIC_AZID_DEV_TOOLS=""` before `next build` and has no `ARG NEXT_PUBLIC_AZID_DEV_TOOLS`', () => {
    const df = readRepoFile('apps', 'web', 'Dockerfile');
    expect(df).not.toMatch(/^\s*ARG\s+NEXT_PUBLIC_AZID_DEV_TOOLS\b/m);
    expect(df).toMatch(/ENV\s+[^\n]*NEXT_PUBLIC_AZID_DEV_TOOLS=""/);
    const envPos = df.search(/ENV\s+[^\n]*NEXT_PUBLIC_AZID_DEV_TOOLS=""/);
    const buildPos = df.search(/run build/);
    expect(envPos).toBeGreaterThan(-1);
    expect(buildPos).toBeGreaterThan(envPos);
  });

  // WP9 robustness rule: a stack test that stops, restarts or recreates a service restores it in `finally` with
  // `docker compose up -d --wait <svc>` (helpers/stack-health.ts `restoreService`). `docker compose start` cannot bring
  // back a removed container and does not wait for health, so it is never a restore. Both globalSetups gate on health.
  it('stack tests that stop, restart or recreate a service restore it with `restoreService` in `finally`; both globalSetups gate on health', () => {
    const files = [
      ...walkFiles(fromRoot('tests', 'smoke')).filter((f) => f.endsWith('.ts')),
      ...walkFiles(fromRoot('apps', 'api', 'test', 'stack')).filter((f) => f.endsWith('.ts')),
    ];
    expect(files.length).toBeGreaterThan(5);
    const disruptive =
      /\[\s*(?:\.\.\.[a-zA-Z]+\s*,\s*)?'(?:stop|restart|kill|rm|pause|down)'\s*,|'--force-recreate'|\['compose',\s*'(?:stop|restart|kill|rm|pause|down)'/;
    const problems: string[] = [];
    let disruptiveFiles = 0;
    for (const f of files) {
      const r = rel(f);
      const src = stripComments(readRepoFile(r));
      if (/\bstartService\s*\(|\[\s*'start'\s*,/.test(src)) problems.push(`${r}: uses \`docker compose start\` to restore a service`);
      if (!disruptive.test(src)) continue;
      disruptiveFiles++;
      if (!/\bfinally\s*\{[\s\S]*?\b(?:restoreService|recreate)\s*\(/.test(src)) {
        problems.push(`${r}: stops/restarts/recreates a service without restoring it in \`finally\``);
      }
    }
    expect(problems).toEqual([]);
    // Non-vacuous: the Redis-stop, Kamailio-recreate and FreeSWITCH-restart tests are among the scanned files.
    expect(disruptiveFiles).toBeGreaterThanOrEqual(3);

    const health = readRepoFile('tests', 'helpers', 'stack-health.ts');
    expect(health).toMatch(/'up',\s*'-d',\s*'--wait'/);
    for (const svc of ['postgres', 'redis', 'clickhouse', 'garage', 'freeswitch', 'kamailio', 'coturn', 'rtpengine']) {
      expect(health, svc).toContain(`'${svc}'`);
    }
    for (const setup of [
      ['tests', 'helpers', 'smoke-global-setup.ts'],
      ['apps', 'api', 'test', 'stack', 'global-setup.ts'],
    ]) {
      expect(readRepoFile(...setup), setup.join('/')).toMatch(/ensureRequiredServicesHealthy\(/);
    }
  });

  it('L-f & L-g in CI and Playwright: `retain-on-failure`, trace redaction, retention-days 3, web image `/dev/call` check', () => {
    const pw = readRepoFile('tests', 'playwright.config.ts');
    expect(pw).toMatch(/trace:\s*'retain-on-failure'/);
    const ci = readRepoYaml<{ jobs?: Record<string, { steps?: Array<{ name?: string; run?: string; with?: Record<string, unknown> }> }> }>(
      '.github',
      'workflows',
      'ci.yml',
    );
    const dockerJob = ci.jobs?.['docker-build'];
    const dockerRuns = (dockerJob?.steps ?? []).map((s) => s.run ?? '').join('\n');
    expect(dockerRuns).toContain('/dev/call');
    expect(dockerRuns).toContain('NEXT_PUBLIC_AZID_DEV_TOOLS');

    const e2eJob = ci.jobs?.['e2e'];
    const e2eRuns = (e2eJob?.steps ?? []).map((s) => s.run ?? '').join('\n');
    expect(e2eRuns).toContain('redact-traces.mjs');
    const upload = (e2eJob?.steps ?? []).find((s) => s.with?.['name'] === 'playwright-traces');
    expect(upload?.with?.['retention-days']).toBe(3);

    const apiPkg = readRepoJson<{ dependencies?: Record<string, string> }>('apps', 'api', 'package.json');
    expect(apiPkg.dependencies?.['modesl']).toBeUndefined();
  });
});
