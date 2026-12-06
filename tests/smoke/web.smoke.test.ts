// Spec 19 §8 1.5 web.smoke (S) — next build + standalone server.
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { describeWithDocker } from '../helpers/docker.js';
import { fromRoot, runPnpm, type ExecResult } from '../helpers/repo.js';

const STANDALONE_APP = fromRoot('apps', 'web', '.next', 'standalone', 'apps', 'web');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

/** Polls until the server answers (bounded by a deadline, no fixed sleeps in assertions). */
async function waitForHttp(url: string, deadlineMs: number): Promise<void> {
  const end = Date.now() + deadlineMs;
  let last: unknown;
  while (Date.now() < end) {
    try {
      await fetch(url);
      return;
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error(`server at ${url} never came up: ${String(last)}`);
}

await describeWithDocker('1.5 Smoke: web', () => {
  let build: ExecResult;
  let server: ChildProcess | undefined;
  let base = '';
  let serverLog = '';

  beforeAll(async () => {
    build = await runPnpm(['--filter', '@azidtalk/web', 'build'], { cwd: fromRoot(), timeoutMs: 600_000 });
    if (build.code !== 0) return;
    // `output: 'standalone'` doesn't copy static assets; the Dockerfile does, so mirror it here.
    cpSync(fromRoot('apps', 'web', '.next', 'static'), fromRoot('apps', 'web', '.next', 'standalone', 'apps', 'web', '.next', 'static'), {
      recursive: true,
    });
    if (existsSync(fromRoot('apps', 'web', 'public'))) {
      cpSync(fromRoot('apps', 'web', 'public'), fromRoot('apps', 'web', '.next', 'standalone', 'apps', 'web', 'public'), {
        recursive: true,
      });
    }
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, ['server.js'], {
      cwd: STANDALONE_APP,
      env: { ...process.env, PORT: String(port), HOSTNAME: '127.0.0.1', NODE_ENV: 'production' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    server.stdout?.on('data', (d) => (serverLog += String(d)));
    server.stderr?.on('data', (d) => (serverLog += String(d)));
    await waitForHttp(base, 60_000);
  }, 700_000);

  afterAll(() => {
    server?.kill();
  });

  it('`next build` succeeds', () => {
    expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
    expect(existsSync(path.join(STANDALONE_APP, 'server.js')), 'standalone server.js missing (output: "standalone"?)').toBe(true);
  });

  it('`GET /` redirects to `/phone` and `GET /login` on the standalone server returns 200 with landmarks', async () => {
    expect(base, `server not started: ${serverLog}`).not.toBe('');
    const rootRes = await fetch(`${base}/`, { redirect: 'manual' });
    expect([200, 307, 308]).toContain(rootRes.status);
    if (rootRes.status === 307 || rootRes.status === 308) {
      expect(rootRes.headers.get('location')).toMatch(/\/phone$/);
    }

    const res = await fetch(`${base}/login`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get('x-powered-by')).toBeNull();
    expect(html).toMatch(/<html[^>]*\blang="en"/);
    expect(html).toMatch(/<header[\s>]/);
    expect(html).toMatch(/<main[\s>]/);
    expect(html).toContain('AZID TALK');
  });

  it('the CSS includes Tailwind utility classes used by `AppShell`', async () => {
    const source = readFileSync(fromRoot('apps', 'web', 'src', 'components', 'shell', 'app-shell.tsx'), 'utf8');
    const classTokens = new Set<string>();
    for (const m of source.matchAll(/className=(?:"([^"]*)"|\{\s*(?:cn\()?\s*["'`]([^"'`]*)["'`])/g)) {
      for (const t of (m[1] ?? m[2] ?? '').split(/\s+/)) if (/^[a-z][a-z0-9-]*$/.test(t)) classTokens.add(t);
    }
    expect(classTokens.size, 'AppShell uses no plain Tailwind utility classes').toBeGreaterThan(0);

    const html = await (await fetch(`${base}/login`)).text();
    const hrefs = [...html.matchAll(/<link[^>]+href="([^"]+\.css[^"]*)"/g)].map((m) => m[1]!);
    expect(hrefs.length, 'no stylesheet linked from /login').toBeGreaterThan(0);
    let css = '';
    for (const href of hrefs) {
      const r = await fetch(new URL(href, base));
      expect(r.status, href).toBe(200);
      css += await r.text();
    }
    const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const used = [...classTokens].filter((t) => new RegExp(`\\.${escape(t)}(?![\\w-])`).test(css));
    expect(used.length, `none of [${[...classTokens].join(' ')}] found in the built CSS`).toBeGreaterThan(0);
  });
});
