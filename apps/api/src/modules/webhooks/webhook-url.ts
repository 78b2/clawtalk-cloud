/**
 * What a customer-configured webhook URL may look like, and which hosts may be called (Sprint 11, task 6.8 D5). Pure.
 *
 * The URL is checked twice: when it is saved (flow validation, automation rules) and again when it is called, so a host
 * removed from the allow-list stops working at once. The IP check (ip-policy.ts) runs after DNS, on the answer.
 */
import { isIP } from 'node:net';

export type WebhookRefusal = 'invalid_url' | 'scheme' | 'credentials' | 'port' | 'ip_literal' | 'host_not_allowed';

export type WebhookUrlCheck =
  | { readonly ok: true; readonly protocol: 'http:' | 'https:'; readonly hostname: string; readonly port: number; readonly path: string }
  | { readonly ok: false; readonly reason: WebhookRefusal };

export const WEBHOOK_URL_MAX_LENGTH = 2048;
export const MAX_ALLOWED_HOSTS = 50;

/** A DNS name with at least one dot and an alphabetic top label: rejects IPv4 text (`10.0.0.1`) and bare labels. */
const HOSTNAME_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
/**
 * True when the raw text holds a space, a control character or DEL. The WHATWG parser silently strips some of them, so
 * they are refused before parsing (a CR/LF in a URL is how a header is smuggled into a request).
 */
function hasControlOrSpace(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return true;
  }
  return false;
}

/**
 * Plain http is a development convenience only. Read where the URL is checked, so the flow executor, the flow schema and
 * the automation API all agree. NODE_ENV is validated at boot, so an unset value cannot slip through as "development".
 */
export function webhookHttpAllowed(): boolean {
  return process.env['NODE_ENV'] === 'development';
}

/**
 * Normalises one allow-list entry: lower case, no trailing dot. Returns null for anything that is not a plain DNS name
 * (wildcards, URLs, ports, paths, IP addresses, single labels).
 */
export function normalizeAllowedHost(raw: string): string | null {
  const host = raw.trim().toLowerCase().replace(/\.$/, '');
  if (host.length === 0 || host.length > 253 || !HOSTNAME_RE.test(host)) return null;
  return host;
}

/** Scheme, shape, port and credentials only. The host allow-list is checked by {@link checkWebhookUrl}. */
export function checkWebhookUrlShape(raw: string, allowHttp: boolean): WebhookUrlCheck {
  if (raw.length === 0 || raw.length > WEBHOOK_URL_MAX_LENGTH || hasControlOrSpace(raw)) {
    return { ok: false, reason: 'invalid_url' };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }

  const protocol = url.protocol;
  if (protocol !== 'https:' && !(protocol === 'http:' && allowHttp)) return { ok: false, reason: 'scheme' };
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'credentials' };

  const hostname = url.hostname;
  if (hostname.startsWith('[') || isIP(hostname) !== 0) return { ok: false, reason: 'ip_literal' };
  if (!HOSTNAME_RE.test(hostname)) return { ok: false, reason: 'host_not_allowed' };

  const expectedPort = protocol === 'https:' ? 443 : 80;
  const port = url.port === '' ? expectedPort : Number(url.port);
  if (port !== expectedPort) return { ok: false, reason: 'port' };

  return { ok: true, protocol, hostname, port, path: `${url.pathname}${url.search}` };
}

/**
 * The full check for a call: shape, then the host must be an allow-listed name or one of its subdomains. An empty
 * allow-list refuses everything.
 */
export function checkWebhookUrl(raw: string, opts: { allowHttp: boolean; allowedHosts: readonly string[] }): WebhookUrlCheck {
  const shape = checkWebhookUrlShape(raw, opts.allowHttp);
  if (!shape.ok) return shape;
  const allowed = opts.allowedHosts.map((h) => h.toLowerCase());
  const listed = allowed.some((h) => shape.hostname === h || shape.hostname.endsWith(`.${h}`));
  return listed ? shape : { ok: false, reason: 'host_not_allowed' };
}
