// Playwright E2E (spec 20 §10.4, spec 21 §11.4). Chromium only, fake media devices, one worker: the scenarios assert
// on shared server state (FS channel counts, rtpengine sessions, Kamailio usrloc, CDR rows, Redis keys), so they never
// run in parallel.
//
// TLS: WSS (Kamailio 7443) and TURNS (coturn 5349) present the mkcert dev cert (D5). Chromium trusts it only
// after `mkcert -install`. Until then, and always in CI, the run uses `ignoreHTTPSErrors` (page-level fetch/WSS)
// plus `--ignore-certificate-errors` (covers the WebRTC TURNS path [U spec 20 §13]). Set AZID_E2E_STRICT_TLS=1
// after `mkcert -install` to run with full certificate verification locally.
//
// L-g (spec 21 §11.4): traces are `retain-on-failure` in every mode. They can hold credential-bearing bodies, so CI
// runs e2e/support/redact-traces.mjs over e2e/.output before uploading, and no HTML report is produced (it would
// embed unredacted copies of the traces).
//
// Locally, `reuseExistingServer` attaches to servers already listening (e.g. a manual `pnpm dev` API on 4000 and web
// on 3000). Those were not started with the E2E env (SIP TTL 90 s), so the TTL-sensitive Sprint 3 scenarios (8, 9, 17)
// say so in their failure message; stop them for a faithful local run. CI never reuses.
import { defineConfig, devices } from '@playwright/test';

const CI = !!process.env.CI;
const STRICT_TLS = process.env.AZID_E2E_STRICT_TLS === '1' && !CI;

// Must equal WEB_ORIGIN exactly: Kamailio's WS Origin check (spec 20 §6) and the API's Origin/CORS check compare it.
const WEB_URL = 'http://localhost:3000';
const AUTH_API = 'http://localhost:4000';
const SIP_WSS_URL = 'wss://localhost:7443';
const WEB_PROD_PORT = 3100;
const TURNS_ONLY = 'turns:localhost:5349?transport=tcp';

const api = (port: number, extraEnv: Record<string, string>, prefix = '') => ({
  // `start` = node --env-file-if-exists=../../.env dist/main.js; explicit env below wins over .env.
  command: `${prefix}pnpm --filter @azidtalk/api start`,
  url: `http://localhost:${port}/health`,
  reuseExistingServer: !CI,
  timeout: 300_000,
  stdout: 'pipe' as const,
  stderr: 'pipe' as const,
  env: { NODE_ENV: 'development', DEV_CREDENTIALS_ENABLED: 'true', PORT: String(port), ...extraEnv },
});

// Only the auth API (4000) runs the ESL bridge; a second bridge would only duplicate CDR writes and log noise.
const NO_ESL = { FS_ESL_NODES: '' };

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  fullyParallel: false,
  workers: 1,
  forbidOnly: CI,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  outputDir: 'e2e/.output/test-results',
  // Cross-process stack lock (tests/helpers/stack-lock.ts): globalSetup acquires (re-entrant under the
  // `pnpm test:e2e` wrapper e2e/support/with-stack-lock.mjs, which already holds it before the webServers start),
  // globalTeardown releases.
  globalSetup: './e2e/support/global-setup.ts',
  globalTeardown: './e2e/support/global-teardown.ts',
  use: {
    baseURL: WEB_URL,
    ignoreHTTPSErrors: !STRICT_TLS,
    trace: 'retain-on-failure',
    video: CI ? 'retain-on-failure' : 'off',
    permissions: ['microphone'],
  },
  projects: [
    {
      name: 'chromium',
      testIgnore: '**/no-mic.e2e.ts',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: {
          args: [
            '--use-fake-ui-for-media-stream',
            '--use-fake-device-for-media-stream',
            '--autoplay-policy=no-user-gesture-required',
            ...(STRICT_TLS ? [] : ['--ignore-certificate-errors']),
          ],
        },
      },
    },
    // Spec 21 §17: no input device. Same browser WITHOUT --use-fake-device-for-media-stream, so getUserMedia sees no
    // fake mic (NotFoundError on a host without one). The fake UI flag stays so no permission prompt can block.
    {
      name: 'chromium-no-mic',
      testMatch: '**/no-mic.e2e.ts',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: {
          args: [
            '--use-fake-ui-for-media-stream',
            '--autoplay-policy=no-user-gesture-required',
            ...(STRICT_TLS ? [] : ['--ignore-certificate-errors']),
          ],
        },
      },
    },
  ],
  // Started in order, each awaited before the next (Playwright starts webServers before globalSetup).
  webServer: [
    // 1. Pre-flight (stack healthy + db:seed:dev), API build, then the Sprint 2 regression API: dev issuer at the
    //    `.env` SIP TTL (support/phone.ts API_DEV_URL). First on purpose: 4003 is never a developer's own server, so
    //    the pre-flight, build and seed run even when 4000/3000 are reused.
    api(4003, NO_ESL, 'node e2e/support/prepare-stack.mjs && pnpm --filter @azidtalk/api build && '),
    // 2. The auth API the web app talks to: spec 21 §11.4 E2E TTL of 90 s (refresh at 72 s), dev issuer on, ESL on.
    api(4000, { SIP_CREDENTIAL_TTL_SECONDS: '90' }),
    // 3. Sprint 2 scenario 5: TURN-TLS only.
    api(4001, { TURN_URLS: TURNS_ONLY, ...NO_ESL }),
    // 4. Sprint 2 scenario 12: 60 s credential TTL.
    api(4002, { SIP_CREDENTIAL_TTL_SECONDS: '60', ...NO_ESL }),
    // 5. Production build WITHOUT the dev-tools flag (Sprint 2 #13, Sprint 3 #11 CSP and #12), served like the image
    //    (standalone server.js, `.next/static` copied in). Built before `next dev` starts; Next 16 keeps dev output in
    //    .next/dev, so the two do not collide.
    {
      command: `pnpm --filter @azidtalk/web build && node e2e/support/start-web-prod.mjs ${WEB_PROD_PORT}`,
      url: `http://127.0.0.1:${WEB_PROD_PORT}/`,
      reuseExistingServer: !CI,
      timeout: 600_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { NODE_ENV: 'production', NEXT_PUBLIC_AZID_DEV_TOOLS: '', NEXT_PUBLIC_API_URL: AUTH_API, SIP_WSS_URL },
    },
    // 6. The web dev server the scenarios drive.
    {
      command: 'pnpm --filter @azidtalk/web dev',
      url: WEB_URL,
      reuseExistingServer: !CI,
      timeout: 300_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { NEXT_PUBLIC_AZID_DEV_TOOLS: '1', NEXT_PUBLIC_API_URL: AUTH_API, SIP_WSS_URL },
    },
  ],
});
