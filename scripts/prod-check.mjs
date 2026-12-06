#!/usr/bin/env node
// Sprint 12: production-readiness check for the env file that `compose.prod.yaml` and the API read.
//
//   node scripts/prod-check.mjs [--file <path>]     (default: $AZID_ENV_FILE, else .env.prod)
//
// The flag is --file, not --env-file: Node 26 reads --env-file itself, even after the script path.
// Exits 0 when every rule passes, 1 otherwise. It prints the KEY NAME of each problem, never a value.
// Only the env file is read (not the shell environment), so the result is the same on every machine.
// Mirrors the API's Zod rules (apps/api/src/config/env.schema.ts) and the compose overlay's pins.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

/** Keys that must be present and non-empty in the production env file. */
export const REQUIRED_PROD_KEYS = [
  // Public surface and TLS (Caddy).
  'NODE_ENV',
  'PUBLIC_DOMAIN',
  'ACME_EMAIL',
  'WEB_ORIGIN',
  'TLS_CERT_DIR',
  // SIP, TURN and the telephony bridge.
  'SIP_DOMAIN',
  'SIP_WSS_URL',
  'SIP_CREDENTIAL_TTL_SECONDS',
  'TURN_REALM',
  'TURN_URLS',
  'FS_ESL_NODES',
  'FS_ESL_PASSWORD',
  // API auth and cookies.
  'JWT_SECRET',
  'JWT_ISSUER',
  'JWT_AUDIENCE',
  'AUTH_COOKIE_SECURE',
  'DEV_CREDENTIALS_ENABLED',
  'TRUST_PROXY_HOPS',
  // Databases and caches.
  'DATABASE_URL',
  'DATABASE_MIGRATE_URL',
  'REDIS_URL',
  'POSTGRES_PASSWORD',
  'AZID_OWNER_PASSWORD',
  'AZID_APP_PASSWORD',
  'REDIS_API_PASSWORD',
  'REDIS_KAMAILIO_PASSWORD',
  'CLICKHOUSE_PASSWORD',
  // Secrets for the edge and the object store.
  'KAMAILIO_AUTH_SECRET',
  'TURN_AUTH_SECRET',
  'GARAGE_RPC_SECRET',
  'GARAGE_DEFAULT_ACCESS_KEY',
  'GARAGE_DEFAULT_SECRET_KEY',
];

/** Secrets the API or the edge refuses to start with when shorter than 32 characters. */
const MIN_32 = ['JWT_SECRET', 'KAMAILIO_AUTH_SECRET', 'TURN_AUTH_SECRET', 'FS_ESL_PASSWORD'];

const PLACEHOLDER = /^__[A-Z0-9_]+__$|^(changeme|change-me|replace-me|todo)$/i;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/** Dotenv subset: `KEY=VALUE` lines, `#` comments, optional single or double quotes. No expansion. */
export function parseEnvText(text) {
  const map = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    map.set(line.slice(0, eq).trim(), value);
  }
  return map;
}

function urlUser(value) {
  try {
    return new URL(value).username;
  } catch {
    return undefined;
  }
}

/**
 * Returns the problems as strings that name a key and a rule, never a value. An empty array means ready.
 * @param {Record<string, string>} env
 * @returns {string[]}
 */
export function checkProdEnv(env) {
  const problems = [];
  const get = (k) => (env[k] ?? '').trim();

  for (const k of REQUIRED_PROD_KEYS) {
    const v = get(k);
    if (v === '') problems.push(`${k}: is missing or empty`);
    else if (PLACEHOLDER.test(v)) problems.push(`${k}: still holds a template placeholder`);
  }
  for (const k of MIN_32) {
    const v = get(k);
    if (v !== '' && v.length < 32) problems.push(`${k}: must be at least 32 characters`);
  }

  const exact = (k, want) => {
    if (get(k) !== '' && get(k) !== want) problems.push(`${k}: must be '${want}' in production`);
  };
  exact('NODE_ENV', 'production');
  exact('DEV_CREDENTIALS_ENABLED', 'false');
  exact('AUTH_COOKIE_SECURE', 'true');
  exact('TRUST_PROXY_HOPS', '1');

  if (get('NEXT_PUBLIC_AZID_DEV_TOOLS') === '1') problems.push('NEXT_PUBLIC_AZID_DEV_TOOLS: must not be 1 in production (dev tools)');

  const domain = get('PUBLIC_DOMAIN');
  if (domain !== '') {
    const ok = HOSTNAME.test(domain) && domain.toLowerCase() !== 'localhost' && !IPV4.test(domain) && !domain.includes(':');
    if (!ok) problems.push('PUBLIC_DOMAIN: must be a bare DNS name (no scheme, port, IP or localhost)');
    else if (get('WEB_ORIGIN') !== `https://${domain}`) problems.push('WEB_ORIGIN: must equal https://<PUBLIC_DOMAIN>');
  }

  if (get('ACME_EMAIL') !== '' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(get('ACME_EMAIL')))
    problems.push('ACME_EMAIL: must be an email address');
  if (get('SIP_WSS_URL') !== '' && !get('SIP_WSS_URL').startsWith('wss://')) problems.push('SIP_WSS_URL: must start with wss://');
  if (
    get('TURN_URLS') !== '' &&
    !get('TURN_URLS')
      .split(',')
      .every((u) => /^turns?:/.test(u.trim()))
  ) {
    problems.push('TURN_URLS: every entry must start with turn: or turns:');
  }
  const ttl = get('SIP_CREDENTIAL_TTL_SECONDS');
  if (ttl !== '' && !(/^\d+$/.test(ttl) && Number(ttl) >= 60 && Number(ttl) <= 86400)) {
    problems.push('SIP_CREDENTIAL_TTL_SECONDS: must be an integer from 60 to 86400');
  }

  // Each database URL must use its own role (ADR-0003): the API runs as azid_app, migrations as azid_owner.
  if (get('DATABASE_URL') !== '' && urlUser(get('DATABASE_URL')) !== 'azid_app') {
    problems.push('DATABASE_URL: must connect as azid_app (the runtime role)');
  }
  if (get('DATABASE_MIGRATE_URL') !== '' && urlUser(get('DATABASE_MIGRATE_URL')) !== 'azid_owner') {
    problems.push('DATABASE_MIGRATE_URL: must connect as azid_owner (the migration role)');
  }
  if (get('REDIS_URL') !== '' && urlUser(get('REDIS_URL')) !== 'azid_api') problems.push('REDIS_URL: must authenticate as azid_api');

  return problems;
}

/** Host-side checks that need the filesystem (run by the CLI only). Names the paths, never the contents. */
export function checkHostFiles(env, exists = existsSync) {
  const problems = [];
  const dir = (env['TLS_CERT_DIR'] ?? '').trim();
  // The names are the ones infra/kamailio/tls.cfg and infra/coturn/turnserver.conf read today.
  if (dir !== '') {
    for (const f of ['dev.crt', 'dev.key']) {
      if (!exists(path.join(dir, f))) problems.push(`TLS_CERT_DIR: ${f} not found in the directory`);
    }
  }
  return problems;
}

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

function main(argv, processEnv = process.env) {
  const file = argValue(argv, '--file') ?? processEnv['AZID_ENV_FILE'] ?? '.env.prod';
  if (!existsSync(file) || !statSync(file).isFile()) {
    console.error(`prod-check: env file not found: ${file} (create it from infra/prod/env.prod.example)`);
    return 1;
  }
  const env = Object.fromEntries(parseEnvText(readFileSync(file, 'utf8')));
  const problems = [...checkProdEnv(env), ...checkHostFiles(env)];
  if (problems.length > 0) {
    console.error(`prod-check: ${problems.length} problem(s) in ${file}:`);
    for (const p of problems) console.error(`  - ${p}`);
    return 1;
  }
  console.log(`prod-check: OK (${file})`);
  return 0;
}

const isMain = process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) process.exitCode = main(process.argv.slice(2));
