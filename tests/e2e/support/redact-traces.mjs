#!/usr/bin/env node
// L-g (spec 21 §11.4): scrub credential-bearing data from Playwright output before CI uploads it as an artifact.
//
//   node tests/e2e/support/redact-traces.mjs [dir]      (default: tests/e2e/.output)
//
// - Deletes files that must never be uploaded: `.env*`, `*.key`, `*.pem`, `*.crt`, `*.p12`, `*.pfx`.
// - Rewrites every trace zip (jszip) and every loose text file:
//     literal secret values (env keys *PASSWORD*, *SECRET*, *TOKEN*, *_KEY), `password`/`accessToken`/`credential`/
//     `token`/`refreshToken` JSON fields (plain and JSON-escaped), Authorization/Cookie/Set-Cookie header values,
//     `azid_rt=` cookie values, Bearer tokens, JWTs, SIP `Authorization: Digest` / `Proxy-Authorization: Digest`
//     parameters, and values typed into password fields.
// - Re-scans the result and fails (exit 1) if anything still matches. A zip it cannot parse is deleted (fail closed).
// Prints counts only, never a matched value.
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const R = '[REDACTED]';
const FIELD = '(?:password|accessToken|refreshToken|credential|token)';
const HEADER = '(?:authorization|proxy-authorization|cookie|set-cookie|azid_rt)';

/** Rule list: [name, regex, replacement]. Order matters only for readability; each is idempotent. */
const RULES = [
  // "password":"x"  ->  "password":"[REDACTED]"
  ['json-field', new RegExp(`("${FIELD}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'gi'), `$1"${R}"`],
  // \"password\":\"x\"  (JSON inside a JSON string, e.g. postData in trace.network)
  ['json-field-escaped', new RegExp(`(\\\\"${FIELD}\\\\"\\s*:\\s*\\\\")(?:(?!\\\\").)*(\\\\")`, 'gi'), `$1${R}$2`],
  // {"name":"Authorization","value":"..."}  (HAR-style headers and cookie lists)
  ['header-pair', new RegExp(`("name"\\s*:\\s*"${HEADER}"\\s*,\\s*"value"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'gi'), `$1"${R}"`],
  ['azid_rt', /azid_rt=(?!\[REDACTED\])[^;"\s\\,]+/g, `azid_rt=${R}`],
  ['bearer', /Bearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]+/g, `Bearer ${R}`],
  ['jwt', /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+/g, R],
  // SIP digest (also matches the parameters when quotes are JSON-escaped)
  ['sip-digest', /((?:Proxy-)?Authorization:\s*Digest)\s+(?:[A-Za-z-]+=(?:\\?"[^"\\]*\\?"|[^,\s\\"]+)\s*,?\s*)+/gi, `$1 ${R}`],
  // Playwright `fill` on a password field: {"selector":"...Password...", ..., "value":"x"}
  ['password-fill', /("selector"\s*:\s*"(?:[^"\\]|\\.)*?password(?:[^"\\]|\\.)*"[^{}]*?"value"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, `$1"${R}"`],
];

/** Patterns that must not survive redaction (checked after rewriting). */
const LEAKS = [
  ['json-field', new RegExp(`"${FIELD}"\\s*:\\s*"(?!\\[REDACTED\\])[^"]+"`, 'i')],
  ['json-field-escaped', new RegExp(`\\\\"${FIELD}\\\\"\\s*:\\s*\\\\"(?!\\[REDACTED\\])(?!\\\\")`, 'i')],
  ['azid_rt', /azid_rt=v1\./],
  ['jwt', /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+/],
  ['sip-digest', /Authorization:\s*Digest\s+(?!\[REDACTED\])[A-Za-z]/i],
  ['bearer', /Bearer\s+(?!\[REDACTED\])[A-Za-z0-9]/],
  ['password-fill', /"selector"\s*:\s*"(?:[^"\\]|\\.)*?password(?:[^"\\]|\\.)*"[^{}]*?"value"\s*:\s*"(?!\[REDACTED\])[^"]/i],
];

const FORBIDDEN = [/^\.env/, /\.(key|pem|crt|p12|pfx)$/i];

/** Secret values from the env (CI exports `.env` into the job env) and from the root `.env`, if present. */
export function collectSecrets(env = process.env, dotenvFile) {
  const values = new Set();
  const add = (k, v) => {
    if (/PASSWORD|SECRET|TOKEN|_KEY$/.test(k) && typeof v === 'string' && v.length >= 8) values.add(v);
  };
  for (const [k, v] of Object.entries(env)) add(k, v);
  if (dotenvFile && existsSync(dotenvFile)) {
    for (const line of readFileSync(dotenvFile, 'utf8').split(/\r?\n/)) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
      if (m) add(m[1], m[2]);
    }
  }
  return [...values];
}

export function redactText(text, secrets = []) {
  let out = text;
  for (const s of secrets) {
    out = out.split(s).join(R);
    const enc = encodeURIComponent(s);
    if (enc !== s) out = out.split(enc).join(R);
  }
  for (const [, re, rep] of RULES) out = out.replace(re, rep);
  return out;
}

/** Names of the leak rules (and `literal-secret`) still matching `text`. */
export function findLeaks(text, secrets = []) {
  const hits = [];
  if (secrets.some((s) => text.includes(s))) hits.push('literal-secret');
  for (const [name, re] of LEAKS) if (re.test(text)) hits.push(name);
  return hits;
}

const isBinary = (buf) => buf.subarray(0, 8192).includes(0);

async function redactZip(file, secrets, report) {
  let zip;
  try {
    zip = await JSZip.loadAsync(readFileSync(file));
  } catch {
    rmSync(file, { force: true });
    report.deleted.push(`${file} (unreadable zip)`);
    return;
  }
  const out = new JSZip();
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    const buf = await entry.async('nodebuffer');
    if (FORBIDDEN.some((re) => re.test(path.basename(entry.name)))) {
      report.deleted.push(`${file}:${entry.name}`);
      continue;
    }
    if (isBinary(buf)) {
      out.file(entry.name, buf);
      continue;
    }
    const text = buf.toString('utf8');
    const red = redactText(text, secrets);
    if (red !== text) report.rewritten++;
    const leaks = findLeaks(red, secrets);
    if (leaks.length) report.leaks.push(`${file}:${entry.name} -> ${leaks.join(',')}`);
    out.file(entry.name, red);
  }
  writeFileSync(file, await out.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

function redactLoose(file, secrets, report) {
  const buf = readFileSync(file);
  if (isBinary(buf)) return;
  const text = buf.toString('utf8');
  const red = redactText(text, secrets);
  if (red !== text) {
    writeFileSync(file, red);
    report.rewritten++;
  }
  const leaks = findLeaks(red, secrets);
  if (leaks.length) report.leaks.push(`${file} -> ${leaks.join(',')}`);
}

function walk(dir) {
  const files = [];
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) files.push(...walk(p));
    else files.push(p);
  }
  return files;
}

/** Redacts `dir` in place. Returns { deleted, rewritten, leaks, files }. */
export async function redactDir(dir, { secrets = [] } = {}) {
  const report = { deleted: [], rewritten: 0, leaks: [], files: 0 };
  if (!existsSync(dir)) return report;
  for (const file of walk(dir)) {
    report.files++;
    if (FORBIDDEN.some((re) => re.test(path.basename(file)))) {
      rmSync(file, { force: true });
      report.deleted.push(file);
    } else if (file.endsWith('.zip')) await redactZip(file, secrets, report);
    else if (!/\.(png|jpe?g|webm|gif|ico|woff2?)$/i.test(file)) redactLoose(file, secrets, report);
  }
  return report;
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/**
 * Used by with-stack-lock.mjs after every `pnpm test:e2e` run (local runs too), with the secrets of the job env and
 * the root `.env`. Throws when a leak survives.
 */
export async function redactTracesInDir(dir) {
  const report = await redactDir(dir, { secrets: collectSecrets(process.env, path.join(repoRoot, '.env')) });
  if (report.leaks.length) throw new Error(`${report.leaks.length} leak(s) survived redaction in ${dir}`);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = repoRoot;
  const dir = path.resolve(process.argv[2] ?? path.join(root, 'tests', 'e2e', '.output'));
  const report = await redactDir(dir, { secrets: collectSecrets(process.env, path.join(root, '.env')) });
  process.stdout.write(
    `redact-traces: ${report.files} file(s), ${report.rewritten} rewritten, ${report.deleted.length} deleted, ${report.leaks.length} leak(s)\n`,
  );
  for (const d of report.deleted) process.stdout.write(`  deleted ${path.relative(dir, d.split(':')[0]) || d}\n`);
  for (const l of report.leaks) process.stderr.write(`  LEAK (rule names only) ${l}\n`);
  if (report.leaks.length) process.exit(1);
}
