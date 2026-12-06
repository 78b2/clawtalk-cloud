// Sprint 12: the Vonage Messages adapter. `fetch` is a stub: no test reaches Vonage. Keys are generated per run.
import { createVerify, generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  ProviderRejectedError,
  ProviderUnavailableError,
  type ProviderSendRequest,
} from '../../src/modules/messaging/messaging.provider.js';
import { VONAGE_MESSAGES_URL, VonageMessagesAdapter } from '../../src/modules/messaging/vonage-messages.adapter.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const APP_ID = '11111111-2222-4333-8444-555555555555';
const BODY_MARKER = 'BODY-MARKER-VONAGE-7741';

type FetchCall = { readonly url: string; readonly init: RequestInit };

function stubFetch(answer: () => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const http = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer();
  });
  return { http: http as unknown as typeof fetch, calls };
}

const accepted = () =>
  new Response(JSON.stringify({ message_uuid: 'mu-9' }), { status: 202, headers: { 'content-type': 'application/json' } });

function adapterWith(http: typeof fetch, now = Date.UTC(2026, 11, 3, 12, 0, 0)) {
  return new VonageMessagesAdapter({ applicationId: APP_ID, privateKeyPem: privateKey }, http, () => now);
}

function bearerOf(init: RequestInit): string {
  const headers = init.headers as Record<string, string>;
  return headers.Authorization!.replace(/^Bearer /, '');
}

/** The JSON body the adapter sent. The adapter always sends a string body. */
function jsonBody(init: RequestInit): unknown {
  return JSON.parse(init.body as string);
}

const smsRequest = (over: Partial<ProviderSendRequest> = {}): ProviderSendRequest => ({
  channel: 'SMS',
  from: '+15550100',
  to: '+15550199',
  body: `hello ${BODY_MARKER}`,
  clientRef: randomUUID(),
  ...over,
});

describe('Vonage Messages adapter (Sprint 12)', () => {
  it('posts to the Messages API endpoint', () => {
    expect(VONAGE_MESSAGES_URL).toBe('https://api.nexmo.com/v1/messages');
  });

  it('sends an SMS as a text message with numbers without a leading plus', async () => {
    const { http, calls } = stubFetch(accepted);
    const req = smsRequest();
    const result = await adapterWith(http).send(req);
    expect(result).toEqual({ providerMessageId: 'mu-9' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(VONAGE_MESSAGES_URL);
    expect(calls[0]!.init.method).toBe('POST');
    expect(jsonBody(calls[0]!.init)).toEqual({
      message_type: 'text',
      channel: 'sms',
      from: '15550100',
      to: '15550199',
      text: req.body,
      client_ref: req.clientRef,
    });
  });

  it('sends a WhatsApp free-text message on the whatsapp channel', async () => {
    const { http, calls } = stubFetch(accepted);
    await adapterWith(http).send(smsRequest({ channel: 'WHATSAPP', from: '+15550100', to: '+15550199' }));
    expect(jsonBody(calls[0]!.init)).toMatchObject({ message_type: 'text', channel: 'whatsapp', from: '15550100', to: '15550199' });
  });

  it('sends a WhatsApp template as a template message with its parameters and locale', async () => {
    const { http, calls } = stubFetch(accepted);
    const req = smsRequest({
      channel: 'WHATSAPP',
      body: 'rendered text',
      template: { id: 'appointment_reminder', language: 'en_US', params: ['Ann', 'Monday'] },
    });
    await adapterWith(http).send(req);
    expect(jsonBody(calls[0]!.init)).toEqual({
      message_type: 'template',
      channel: 'whatsapp',
      from: '15550100',
      to: '15550199',
      template: { name: 'appointment_reminder', parameters: ['Ann', 'Monday'] },
      whatsapp: { locale: 'en_US' },
      client_ref: req.clientRef,
    });
  });

  it('refuses a template on SMS without calling the network', async () => {
    const { http, calls } = stubFetch(accepted);
    const req = smsRequest({ template: { id: 'callback_request', language: 'en_US', params: ['Ann'] } });
    const err = await adapterWith(http)
      .send(req)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderRejectedError);
    expect((err as ProviderRejectedError).code).toBe('template_not_allowed');
    expect(calls).toHaveLength(0);
  });

  it('authenticates each request with a fresh RS256 application JWT (Bearer)', async () => {
    const { http, calls } = stubFetch(accepted);
    const adapter = adapterWith(http, Date.UTC(2026, 11, 3, 12, 0, 0));
    await adapter.send(smsRequest());
    await adapter.send(smsRequest());
    const [t1, t2] = calls.map((c) => bearerOf(c.init));
    expect(t1).not.toBe(t2);
    const [h, p, s] = t1!.split('.');
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString('utf8'))).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(p!, 'base64url').toString('utf8')) as Record<string, unknown>;
    expect(claims.application_id).toBe(APP_ID);
    expect(claims.exp).toBe((claims.iat as number) + 300);
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${h}.${p}`);
    expect(verifier.verify(publicKey, Buffer.from(s!, 'base64url'))).toBe(true);
  });

  it('returns the provider message_uuid as the provider id', async () => {
    const { http } = stubFetch(accepted);
    await expect(adapterWith(http).send(smsRequest())).resolves.toEqual({ providerMessageId: 'mu-9' });
  });

  it('maps a 401 answer to a rejection with a short code, never the provider text', async () => {
    const { http } = stubFetch(() => new Response(`secret echo ${BODY_MARKER}`, { status: 401 }));
    const err = await adapterWith(http)
      .send(smsRequest())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderRejectedError);
    expect((err as ProviderRejectedError).code).toBe('http_401');
    expect(String((err as Error).message)).not.toContain(BODY_MARKER);
  });

  it('maps 429 and 5xx answers to provider unavailable', async () => {
    for (const status of [429, 503]) {
      const { http } = stubFetch(() => new Response('{}', { status }));
      await expect(adapterWith(http).send(smsRequest())).rejects.toBeInstanceOf(ProviderUnavailableError);
    }
  });

  it('maps a network failure to provider unavailable', async () => {
    const { http } = stubFetch(() => Promise.reject(new TypeError('fetch failed')));
    await expect(adapterWith(http).send(smsRequest())).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it('refuses a 202 answer that carries no message_uuid', async () => {
    const { http } = stubFetch(() => new Response('{}', { status: 202, headers: { 'content-type': 'application/json' } }));
    const err = await adapterWith(http)
      .send(smsRequest())
      .catch((e: unknown) => e);
    expect((err as ProviderRejectedError).code).toBe('no_message_id');
  });
});
