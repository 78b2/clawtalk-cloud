import { readRepoFile } from './repo.js';
import { parse as parseYaml } from 'yaml';

export interface ComposeService {
  image?: string;
  build?: string | { context?: string; dockerfile?: string; args?: Record<string, string> | string[] };
  ports?: Array<string | number | { host_ip?: string; target?: number; published?: string | number }>;
  healthcheck?: { test?: string | string[]; disable?: boolean };
  network_mode?: string;
  privileged?: boolean;
  networks?: string[] | Record<string, { ipv4_address?: string } | null>;
  environment?: string[] | Record<string, string | number | boolean | null>;
  command?: string | string[];
  [key: string]: unknown;
}

export interface ComposeFile {
  services: Record<string, ComposeService>;
  networks?: Record<string, { internal?: boolean; ipam?: { config?: Array<{ subnet?: string }> } } | null>;
}

export function readComposeText(): string {
  return readRepoFile('compose.yaml');
}

export function readCompose(): ComposeFile {
  const doc = parseYaml(readComposeText()) as ComposeFile;
  if (!doc || typeof doc !== 'object' || !doc.services) {
    throw new Error('compose.yaml has no `services` map');
  }
  return doc;
}

/** Dev overlay (loopback publishes for host development). Throws ENOENT when missing (clear red reason). */
export const DEV_COMPOSE_FILE = 'compose.dev.yaml';

export function readComposeDevText(): string {
  return readRepoFile(DEV_COMPOSE_FILE);
}

/** Parsed compose.dev.yaml as a raw object (it may legitimately omit keys a full file has). */
export function readComposeDev(): Record<string, unknown> & { services?: Record<string, ComposeService> } {
  const doc = parseYaml(readComposeDevText()) as Record<string, unknown> & { services?: Record<string, ComposeService> };
  if (!doc || typeof doc !== 'object') throw new Error(`${DEV_COMPOSE_FILE} is empty or not a mapping`);
  return doc;
}

/** Container port of a compose `ports:` entry (short or long syntax). */
export function containerPort(p: string | number | { target?: number }): number | undefined {
  if (typeof p === 'object') return p.target;
  const s = String(p).replace(/\/(tcp|udp)$/, '');
  const last = s.split(':').pop()!;
  const n = Number(last.split('-')[0]);
  return Number.isFinite(n) ? n : undefined;
}

export function serviceNetworks(svc: ComposeService): string[] {
  if (!svc.networks) return ['default'];
  return Array.isArray(svc.networks) ? [...svc.networks] : Object.keys(svc.networks);
}

export function serviceIpv4(svc: ComposeService, network: string): string | undefined {
  if (!svc.networks || Array.isArray(svc.networks)) return undefined;
  return svc.networks[network]?.ipv4_address;
}

export function serviceEnv(svc: ComposeService): Array<[string, string]> {
  const env = svc.environment;
  if (!env) return [];
  if (Array.isArray(env)) {
    return env.map((entry) => {
      const eq = entry.indexOf('=');
      return eq === -1 ? [entry, ''] : [entry.slice(0, eq), entry.slice(eq + 1)];
    });
  }
  return Object.entries(env).map(([k, v]) => [k, v === null ? '' : String(v)]);
}

export function commandText(svc: ComposeService): string {
  if (!svc.command) return '';
  return Array.isArray(svc.command) ? svc.command.join(' ') : svc.command;
}

export function entrypointText(svc: ComposeService): string {
  const ep = svc['entrypoint'] as string | string[] | undefined;
  if (!ep) return '';
  return Array.isArray(ep) ? ep.join(' ') : ep;
}

export function healthcheckText(svc: ComposeService): string {
  const t = svc.healthcheck?.test;
  if (!t) return '';
  return Array.isArray(t) ? t.join(' ') : t;
}

/** Long or short `volumes:` entries as `source:target[:mode]` strings. */
export function volumeStrings(svc: ComposeService): string[] {
  const vols = (svc['volumes'] as Array<string | { source?: string; target?: string; read_only?: boolean }> | undefined) ?? [];
  return vols.map((v) => (typeof v === 'string' ? v : `${v.source ?? ''}:${v.target ?? ''}${v.read_only ? ':ro' : ''}`));
}

/** `${VAR...}` references in compose text; `$${VAR}` (container-side escape) is excluded. */
export function composeVarRefs(text: string): Array<{ name: string; modifier: string; raw: string }> {
  const refs: Array<{ name: string; modifier: string; raw: string }> = [];
  const re = /(\$+)\{([A-Za-z_][A-Za-z0-9_]*)([^}]*)\}/g;
  for (const m of text.matchAll(re)) {
    const dollars = m[1]!.length;
    if (dollars % 2 === 0) continue; // $${X} / $$$${X} are escapes, not interpolation
    refs.push({ name: m[2]!, modifier: m[3] ?? '', raw: m[0].slice(dollars - 1) });
  }
  return refs;
}

/** Unbraced `$VAR` interpolation (not `$$VAR`). */
export function composeBareVarRefs(text: string): string[] {
  const names: string[] = [];
  const re = /(\$+)([A-Za-z_][A-Za-z0-9_]*)/g;
  for (const m of text.matchAll(re)) {
    if (m[1]!.length % 2 === 0) continue;
    names.push(m[2]!);
  }
  return names;
}
