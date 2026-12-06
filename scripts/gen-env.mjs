#!/usr/bin/env node
// Generates `.env` from `.env.example` (spec 19 §4, §12.8; env contract frozen in spec 20 §5).
//
// - Every empty secret is filled from the CSPRNG as 32 random bytes, hex-encoded
//   (hex is URL-safe, so it can be substituted into the database and Redis URLs).
// - GARAGE_DEFAULT_ACCESS_KEY is an identifier with a fixed format: GK + 24 hex.
// - KEEP_EMPTY keys look like secrets but stay empty on purpose (KAMAILIO_AUTH_SECRET_PREV: compose
//   falls back to the current secret when it is empty).
// - `__KEY__` placeholders are replaced with the value of KEY.
// - The port of every postgresql:// URL is set to POSTGRES_HOST_PORT.
// - Non-secret values are copied verbatim, including COMPOSE_PATH_SEPARATOR and COMPOSE_FILE (the dev
//   override compose.dev.yaml); the check after pass 2 fails the run if either got lost.
// - Default mode refuses to overwrite an existing `.env` (exit code 1, file untouched).
// - `--add-missing` upgrades an existing `.env`: keys from `.env.example` that are missing are APPENDED.
//   Existing lines and values are never changed or removed. Placeholders in new keys resolve against the
//   existing values first. Keys in `.env` that are no longer in the example are reported by name only, and so
//   are non-secret keys whose existing value differs from the example (spec 21 §5: never silently rewritten).
// - Never prints a secret value.
//
// Usage: node scripts/gen-env.mjs [--add-missing]   (or `pnpm env:init`, `pnpm env:init --add-missing`)
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SECRET_NAME = /(PASSWORD|SECRET|_KEY$|TOKEN)/;
const KEEP_EMPTY = new Set(['KAMAILIO_AUTH_SECRET_PREV', 'TELNYX_API_KEY']);

/** Per-key generators. Anything else that looks like a secret gets `hex32`. */
const hex = (bytes) => randomBytes(bytes).toString('hex');
const GENERATORS = {
  GARAGE_DEFAULT_ACCESS_KEY: () => `GK${hex(12)}`,
  GARAGE_RPC_SECRET: () => hex(32),
  GARAGE_DEFAULT_SECRET_KEY: () => hex(32),
};
const hex32 = () => hex(32);

function fail(message) {
  process.stderr.write(`gen-env: ${message}\n`);
  process.exit(1);
}

const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== '--add-missing');
if (unknown.length) fail(`unknown argument(s): ${unknown.join(' ')} (supported: --add-missing)`);
const addMissing = args.includes('--add-missing');

/** `.env.example` next to the repo root this script lives in, else in the working directory. */
function findExample() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(scriptDir, '..', '.env.example'), path.resolve(process.cwd(), '.env.example')];
  return candidates.find((p) => existsSync(p));
}

function parseLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return undefined;
  const eq = trimmed.indexOf('=');
  if (eq <= 0) return undefined;
  return { key: trimmed.slice(0, eq).trim(), value: trimmed.slice(eq + 1).trim() };
}

const isGenerated = (key) => !KEEP_EMPTY.has(key) && (key in GENERATORS || SECRET_NAME.test(key));

const examplePath = findExample();
if (!examplePath) fail('.env.example not found (looked next to the repo root and in the working directory)');

const envPath = path.join(path.dirname(examplePath), '.env');
const envExists = existsSync(envPath);
if (!addMissing && envExists) {
  fail(`${envPath} already exists; refusing to overwrite it. Delete it first to regenerate, or run with --add-missing to append only missing keys.`);
}

const lines = readFileSync(examplePath, 'utf8').split(/\r?\n/);
const entries = lines.map(parseLine);

// Existing values (only in --add-missing mode). They win over anything from the example.
const existing = new Map();
let existingText = '';
if (addMissing && envExists) {
  existingText = readFileSync(envPath, 'utf8');
  for (const line of existingText.split(/\r?\n/)) {
    const e = parseLine(line);
    if (e) existing.set(e.key, e.value);
  }
}

// Pass 1: values, with secrets generated for keys we are going to write.
const values = new Map();
const toWrite = new Set();
const generated = [];
for (const entry of entries) {
  if (!entry) continue;
  let { key, value } = entry;
  if (existing.has(key)) {
    values.set(key, existing.get(key));
    continue;
  }
  if (value === '' && isGenerated(key)) {
    value = (GENERATORS[key] ?? hex32)();
    generated.push(key);
  }
  values.set(key, value);
  toWrite.add(key);
}

// Pass 2: placeholders and the Postgres host port, only on keys being written.
const pgPort = values.get('POSTGRES_HOST_PORT');
if (pgPort !== undefined && !/^\d{1,5}$/.test(pgPort)) fail('POSTGRES_HOST_PORT must be a port number');
for (const key of toWrite) {
  let value = values.get(key).replace(/__([A-Z0-9_]+)__/g, (match, name) => {
    const sub = values.get(name);
    if (sub === undefined || sub === '') fail(`${key} references ${match}, but ${name} has no value`);
    if (!/^[A-Za-z0-9._~-]+$/.test(sub)) fail(`${key} references ${match}, but ${name} is not URL-safe`);
    return sub;
  });
  if (pgPort && value.startsWith('postgresql://')) {
    value = value.replace(/^(postgresql:\/\/[^@/]*@[^:/]+):\d+(?=\/|$)/, `$1:${pgPort}`);
  }
  values.set(key, value);
}

// The dev override must survive: without COMPOSE_FILE, `docker compose` would start the base file only and the
// host-side API/tests could not reach Postgres, Redis, ClickHouse, Garage or ESL.
for (const key of ['COMPOSE_PATH_SEPARATOR', 'COMPOSE_FILE']) {
  if (values.has(key) && !values.get(key)) fail(`${key} is empty in .env.example`);
}

if (!addMissing || !envExists) {
  const out = lines.map((line, i) => {
    const entry = entries[i];
    return entry ? `${entry.key}=${values.get(entry.key)}` : line;
  });
  let text = out.join('\n');
  if (!text.endsWith('\n')) text += '\n';
  try {
    // `wx` fails if the file appeared in the meantime, so an existing .env is never clobbered.
    writeFileSync(envPath, text, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    fail(`could not write ${envPath}: ${err.code ?? err.message}`);
  }
  process.stdout.write(`gen-env: wrote ${envPath} (${generated.length} secrets generated: ${generated.join(', ')})\n`);
  process.exit(0);
}

// --add-missing on an existing .env: append only.
const exampleKeys = new Set(entries.filter(Boolean).map((e) => e.key));
const stale = [...existing.keys()].filter((k) => !exampleKeys.has(k));
const added = [...toWrite];
if (added.length) {
  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  const prefix = existingText === '' || existingText.endsWith('\n') ? '' : eol;
  const block = [`# Added by gen-env --add-missing (${new Date().toISOString().slice(0, 10)})`, ...added.map((k) => `${k}=${values.get(k)}`)];
  appendFileSync(envPath, prefix + block.join(eol) + eol);
}
process.stdout.write(
  `gen-env: ${envPath}: ${added.length} key(s) added${added.length ? `: ${added.join(', ')}` : ''}` +
    ` (${generated.length} secrets generated${generated.length ? `: ${generated.join(', ')}` : ''}); existing values untouched\n`,
);
if (stale.length) {
  process.stdout.write(`gen-env: no longer in .env.example (left in place, remove by hand when unused): ${stale.join(', ')}\n`);
}
// Non-secret keys whose existing value differs from the example (e.g. a default that changed in a later sprint).
// Reported by NAME only and never rewritten: the existing value may be a deliberate local choice.
// Secrets, placeholder-derived values and postgres URLs are skipped (they always differ by design).
const differs = entries
  .filter(Boolean)
  .filter(({ key }) => existing.has(key) && !isGenerated(key) && !KEEP_EMPTY.has(key))
  .filter(({ value }) => !/__[A-Z0-9_]+__/.test(value) && !value.startsWith('postgresql://'))
  .filter(({ key, value }) => existing.get(key) !== value)
  .map(({ key }) => key);
if (differs.length) {
  process.stdout.write(
    `gen-env: existing value differs from .env.example (NOT changed; update by hand if the new default applies): ${differs.join(', ')}\n`,
  );
}
