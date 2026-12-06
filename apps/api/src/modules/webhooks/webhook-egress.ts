/**
 * The only way the API calls a customer-configured URL (Sprint 11, task 6.8 D5, and the automation webhook action).
 *
 * Order of operations, each step a refusal before the next:
 *   1. The URL: https only (plain http in development), no credentials, default port, no IP literal, on the tenant's
 *      allow-list (webhook-url.ts). No DNS happens for a refused URL.
 *   2. DNS, ONCE: every answer must be a public address (ip-policy.ts). One private address refuses the whole answer.
 *   3. The connection is pinned to the first validated address. The socket never asks DNS again, so an answer that
 *      changes after step 2 (DNS rebinding) cannot change the target. TLS still checks the certificate for the hostname.
 *   4. A fixed POST with three headers and no credentials. Redirects are never followed. The response body is never read:
 *      the status line decides, so a slow or huge body cannot hold a call.
 *
 * One deadline covers DNS, connect and the response. Its expiry is `timeout`; every other failure is `error`. The caller
 * is a call flow (it routes on the outcome) or an automation (it records the outcome), so this never throws for a bad
 * remote answer; it throws only for a programming error (a budget outside 500..3000 ms).
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { isPublicAddress } from './ip-policy.js';
import { checkWebhookUrl, type WebhookRefusal } from './webhook-url.js';

export const WEBHOOK_BUDGET_MIN_MS = 500;
export const WEBHOOK_BUDGET_MAX_MS = 3000;

export type WebhookOutcome = 'success' | 'error' | 'timeout';
export type WebhookReason = 'ok' | 'status' | 'redirect' | 'timeout' | 'dns' | 'blocked_address' | 'connect' | 'tls' | WebhookRefusal;

export interface WebhookRequest {
  readonly url: string;
  /** Already serialised JSON. The caller decides what it contains; the egress adds nothing to it. */
  readonly body: string;
  readonly timeoutMs: number;
  readonly allowedHosts: readonly string[];
  readonly allowHttp: boolean;
}

export interface WebhookResult {
  readonly outcome: WebhookOutcome;
  readonly status: number | null;
  readonly reason: WebhookReason;
}

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

/** What the transport is allowed to do: connect to `address`, present `hostname` in TLS and Host, POST `body`. */
export interface PinnedRequest {
  readonly protocol: 'http:' | 'https:';
  readonly hostname: string;
  readonly port: number;
  readonly path: string;
  readonly address: string;
  readonly family: 4 | 6;
  readonly body: string;
  readonly signal: AbortSignal;
}

/** Seams for the network. Production uses the defaults; tests replace both to play a DNS answer and a socket. */
export interface EgressDeps {
  readonly resolve: (hostname: string) => Promise<readonly ResolvedAddress[]>;
  readonly transport: (req: PinnedRequest) => Promise<{ readonly status: number }>;
}

const USER_AGENT = 'AZIDTalk-Webhook/1';

/** A lookup that always answers with the pinned address, whatever hostname Node asks for. */
function pinnedLookup(address: string, family: 4 | 6): LookupFunction {
  const lookup = (_hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    const wantsAll = typeof options === 'object' && options !== null && (options as { all?: unknown }).all === true;
    if (wantsAll) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
  return lookup as unknown as LookupFunction;
}

/**
 * The pinned transport. Connects to `address`, not to whatever `hostname` resolves to now. Sends exactly the headers
 * below: nothing from the call, no cookie, no Authorization. Resolves with the status as soon as the headers arrive;
 * the body is discarded.
 */
export function sendPinned(req: PinnedRequest): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    if (req.signal.aborted) {
      reject(new Error('aborted before connect'));
      return;
    }
    const payload = Buffer.from(req.body, 'utf8');
    const lib = req.protocol === 'https:' ? https : http;
    const out = lib.request(
      {
        host: req.hostname,
        port: req.port,
        path: req.path,
        method: 'POST',
        agent: false,
        signal: req.signal,
        lookup: pinnedLookup(req.address, req.family),
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'content-length': payload.length,
          'user-agent': USER_AGENT,
          connection: 'close',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        res.destroy(); // the body is never read
        resolve({ status });
      },
    );
    out.on('error', reject);
    out.end(payload);
  });
}

const defaultDeps: EgressDeps = {
  resolve: async (hostname) =>
    (await dns.promises.lookup(hostname, { all: true, verbatim: true })).map(({ address, family }) => ({
      address,
      family: family === 6 ? 6 : 4,
    })),
  transport: sendPinned,
};

/** Rejects as soon as `signal` aborts, whatever `p` is doing. The losing promise is still handled, never unhandled. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => undefined);
    return Promise.reject(new Error('deadline'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('deadline'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

function isTlsError(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
  return code.startsWith('ERR_TLS') || code.startsWith('ERR_SSL') || code.includes('CERT') || code.startsWith('DEPTH_ZERO');
}

function classify(status: number): WebhookResult {
  if (status >= 200 && status <= 299) return { outcome: 'success', status, reason: 'ok' };
  if (status >= 300 && status <= 399) return { outcome: 'error', status, reason: 'redirect' };
  return { outcome: 'error', status, reason: 'status' };
}

const fail = (reason: WebhookReason): WebhookResult => ({ outcome: 'error', status: null, reason });

/** Calls one allow-listed HTTPS URL under the policy above. Never throws for a remote or network failure. */
export async function postWebhookSafely(req: WebhookRequest, deps: EgressDeps = defaultDeps): Promise<WebhookResult> {
  if (!Number.isInteger(req.timeoutMs) || req.timeoutMs < WEBHOOK_BUDGET_MIN_MS || req.timeoutMs > WEBHOOK_BUDGET_MAX_MS) {
    throw new RangeError(`webhook budget must be ${WEBHOOK_BUDGET_MIN_MS}..${WEBHOOK_BUDGET_MAX_MS} ms`);
  }

  const check = checkWebhookUrl(req.url, { allowHttp: req.allowHttp, allowedHosts: req.allowedHosts });
  if (!check.ok) return fail(check.reason);

  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, req.timeoutMs);

  let stage: 'dns' | 'connect' = 'dns';
  try {
    const answer = await untilAborted(deps.resolve(check.hostname), ctrl.signal);
    if (answer.length === 0) return fail('dns');
    if (!answer.every((a) => isPublicAddress(a.address))) return fail('blocked_address');

    const pinned = answer[0]!;
    stage = 'connect';
    const res = await untilAborted(
      deps.transport({
        protocol: check.protocol,
        hostname: check.hostname,
        port: check.port,
        path: check.path,
        address: pinned.address,
        family: pinned.family,
        body: req.body,
        signal: ctrl.signal,
      }),
      ctrl.signal,
    );
    return classify(res.status);
  } catch (err) {
    if (timedOut) return { outcome: 'timeout', status: null, reason: 'timeout' };
    if (stage === 'dns') return fail('dns');
    return fail(isTlsError(err) ? 'tls' : 'connect');
  } finally {
    clearTimeout(timer);
  }
}
