#!/usr/bin/env node
// Scenario 13 (spec 20 §10.4): serve the production web build WITHOUT the dev-tools flag, the way the image does
// (apps/web/Dockerfile): `output: 'standalone'` server.js with `.next/static` (and `public/`, if any) copied in.
// `next start` is not used because it does not support `output: standalone`.
// Usage (after `pnpm --filter @azidtalk/web build`): node e2e/support/start-web-prod.mjs <port>
import { spawn } from 'node:child_process';
import { cpSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const port = process.argv[2] ?? '3100';
const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'apps', 'web');
const standalone = path.join(web, '.next', 'standalone');
const appDir = path.join(standalone, 'apps', 'web');
const server = path.join(appDir, 'server.js');
if (!existsSync(server)) {
  process.stderr.write(`start-web-prod: ${server} missing — is output: 'standalone' set and did the build run?\n`);
  process.exit(1);
}
cpSync(path.join(web, '.next', 'static'), path.join(appDir, '.next', 'static'), { recursive: true });
if (existsSync(path.join(web, 'public'))) cpSync(path.join(web, 'public'), path.join(appDir, 'public'), { recursive: true });

const env = { ...process.env, NODE_ENV: 'production', PORT: port, HOSTNAME: '127.0.0.1' };
delete env.NEXT_PUBLIC_AZID_DEV_TOOLS;
const child = spawn(process.execPath, [server], { cwd: appDir, env, stdio: 'inherit' });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code) => process.exit(code ?? 0));
