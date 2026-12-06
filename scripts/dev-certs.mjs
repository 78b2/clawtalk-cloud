#!/usr/bin/env node
// Dev TLS certificates for Kamailio WSS (7443) and coturn TURNS (spec 20 D5).
//
// Runs `mkcert` to write infra/certs/dev/dev.crt and dev.key (gitignored) with the SANs
// localhost 127.0.0.1 ::1 sip.azidtalk.local. It does NOT run `mkcert -install`: that changes the
// trusted root store and must be done once by the user. Prod uses Let's Encrypt (Sprint 12).
//
// Usage: node scripts/dev-certs.mjs [--force]   (or `pnpm certs:dev`)
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SANS = ['localhost', '127.0.0.1', '::1', 'sip.azidtalk.local'];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'infra', 'certs', 'dev');
const certFile = path.join(outDir, 'dev.crt');
const keyFile = path.join(outDir, 'dev.key');
const force = process.argv.includes('--force');

function fail(message) {
  process.stderr.write(`dev-certs: ${message}\n`);
  process.exit(1);
}

const INSTALL_HELP = [
  'mkcert was not found on PATH.',
  '',
  'Install it (Windows):',
  '  winget install FiloSottile.mkcert',
  '  # open a NEW terminal so PATH picks it up, then trust its local CA once:',
  '  mkcert -install',
  '',
  'macOS: brew install mkcert nss && mkcert -install',
  'Linux: see https://github.com/FiloSottile/mkcert#linux, then mkcert -install',
  '',
  'Then re-run: pnpm certs:dev',
].join('\n');

const version = spawnSync('mkcert', ['-version'], { encoding: 'utf8', shell: false });
if (version.error || version.status !== 0) fail(INSTALL_HELP);

if (existsSync(certFile) && existsSync(keyFile) && !force) {
  process.stdout.write(`dev-certs: ${certFile} and dev.key already exist (use --force to regenerate)\n`);
  process.exit(0);
}

mkdirSync(outDir, { recursive: true });
const res = spawnSync('mkcert', ['-cert-file', certFile, '-key-file', keyFile, ...SANS], {
  encoding: 'utf8',
  shell: false,
});
if (res.error || res.status !== 0) fail(`mkcert failed (exit ${res.status}):\n${res.stderr ?? res.error?.message ?? ''}`);
// The key is mounted :ro into containers; 0644 lets their non-root users read it (dev only, gitignored).
try {
  chmodSync(keyFile, 0o644);
} catch {
  /* best effort on Windows */
}

const caroot = spawnSync('mkcert', ['-CAROOT'], { encoding: 'utf8' }).stdout?.trim();
process.stdout.write(
  `dev-certs: wrote ${certFile} and ${keyFile} (SANs: ${SANS.join(' ')}; mkcert ${version.stdout.trim()})\n` +
    `dev-certs: if the browser does not trust them yet, run once: mkcert -install${caroot ? ` (CA root: ${caroot})` : ''}\n`,
);
