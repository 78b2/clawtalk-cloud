// Sprint 12 (Telnyx): the outbound adapter. SMS goes to POST /v2/messages, WhatsApp to POST /v2/messages/whatsapp, both with
// Bearer auth and an Idempotency-Key equal to our message id. Every call here is stubbed: no test reaches the network.
import { describe, expect, it, vi } from 'vitest';
import { TelnyxMessagingAdapter } from '../../src/modules/messaging/telnyx-messaging.adapter.js';
import {
  ProviderRejectedError,
  ProviderUnavailableError,
  type ProviderSendRequest,
} from '../../src/modules/messaging/messaging.provider.js';

const KEY = 'KEY-SENTINEL-telnyx-test-only';
const PROFILE = '40019f2a-0000-4000-8000-000000000001';
const CLIENT_REF = '2f6c1f7e-5b1a-4c4e-9d0a-1b2c3d4e5f60';
const FROM = '+17735550002';
const TO = '+13125550001';
const BODY_MARKER = 'BODY-SENTINEL-telnyx-must-not-leak';

const sms: ProviderSendRequest = { channel: 'SMS', from: FROM, to: TO, body: `Hello ${BODY_MARKER}`, clientRef: CLIENT_REF };
const waText: ProviderSendRequest = { channel: 'WHATSAPP', from: FROM, to: TO, body: 'Thanks for reaching out', clientRef: CLIENT_REF };
const waTemplate: ProviderSendRequest = {
  channel: 'WHATSAPP',
  from: FROM,
  to: TO,
  body: 'Hello Jane, this is a reminder of your appointment on Friday.',
  clientRef: CLIENT_REF,
  template: { id: 'appointment_reminder', language: 'en_US', params: ['Jane', 'Friday'] },
};

type Call = { readonly url: string; readonly init: RequestInit; readonly text: string };

const hrefOf = (url: string | URL | Request): string => (typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);

/** A stub for global fetch. It records every call (URL and body text) and answers with `answer`. */
function stubFetch(answer: () => Response | Promise<Response>): { http: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const http = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: hrefOf(url), init: init ?? {}, text: typeof init?.body === 'string' ? init.body : '' });
    return answer();
  });
  return { http, calls };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const adapter = (http: typeof fetch) => new TelnyxMessagingAdapter({ apiKey: KEY, messagingProfileId: PROFILE }, http);

describe('Telnyx SMS send (Sprint 12)', () => {
  it('POSTs to /v2/messages with Bearer auth, the profile, and an Idempotency-Key equal to our message id', async () => {
    const { http, calls } = stubFetch(() => json({ data: { id: 'telnyx-sms-1', record_type: 'message' } }));
    await adapter(http).send(sms);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.telnyx.com/v2/messages');
    expect(calls[0]!.init.method).toBe('POST');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(headers['Idempotency-Key']).toBe(CLIENT_REF);
    expect(headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(calls[0]!.text)).toEqual({
      messaging_profile_id: PROFILE,
      from: FROM,
      to: TO,
      text: `Hello ${BODY_MARKER}`,
      type: 'SMS',
    });
  });

  it('returns the provider message id from data.id', async () => {
    const { http } = stubFetch(() => json({ data: { id: 'telnyx-sms-1' } }));
    await expect(adapter(http).send(sms)).resolves.toEqual({ providerMessageId: 'telnyx-sms-1' });
  });

  it('refuses a template on SMS before any call (template_not_allowed)', async () => {
    const { http, calls } = stubFetch(() => json({ data: { id: 'never' } }));
    await expect(
      adapter(http).send({ ...sms, template: { id: 'appointment_reminder', language: 'en_US', params: ['a', 'b'] } }),
    ).rejects.toMatchObject({
      code: 'template_not_allowed',
    });
    expect(calls).toHaveLength(0);
  });
});

describe('Telnyx WhatsApp send (Sprint 12)', () => {
  it('sends free text to POST /v2/messages/whatsapp as a text whatsapp_message, without a profile field', async () => {
    const { http, calls } = stubFetch(() => json({ data: { id: 'telnyx-wa-1' } }));
    await expect(adapter(http).send(waText)).resolves.toEqual({ providerMessageId: 'telnyx-wa-1' });
    expect(calls[0]!.url).toBe('https://api.telnyx.com/v2/messages/whatsapp');
    expect(JSON.parse(calls[0]!.text)).toEqual({
      from: FROM,
      to: TO,
      whatsapp_message: { type: 'text', text: { body: 'Thanks for reaching out', preview_url: false } },
    });
  });

  it('sends an approved template with its parameters in the body component, deterministic language', async () => {
    const { http, calls } = stubFetch(() => json({ data: { id: 'telnyx-wa-2' } }));
    await adapter(http).send(waTemplate);
    expect(calls[0]!.url).toBe('https://api.telnyx.com/v2/messages/whatsapp');
    expect(JSON.parse(calls[0]!.text)).toEqual({
      from: FROM,
      to: TO,
      whatsapp_message: {
        type: 'template',
        template: {
          name: 'appointment_reminder',
          language: { policy: 'deterministic', code: 'en_US' },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: 'Jane' },
                { type: 'text', text: 'Friday' },
              ],
            },
          ],
        },
      },
    });
  });

  it('refuses free text over 4096 bytes before any call (body_too_long), since WhatsApp caps text by bytes', async () => {
    const { http, calls } = stubFetch(() => json({ data: { id: 'never' } }));
    const big = '€'.repeat(1400); // 1400 code points, 4200 UTF-8 bytes
    await expect(adapter(http).send({ ...waText, body: big })).rejects.toMatchObject({ code: 'body_too_long' });
    expect(calls).toHaveLength(0);
  });
});

describe('Telnyx failure mapping (Sprint 12)', () => {
  it('maps 429 and 5xx to unavailable', async () => {
    for (const status of [429, 500, 503]) {
      const { http } = stubFetch(() => json({ errors: [] }, status));
      await expect(adapter(http).send(sms)).rejects.toBeInstanceOf(ProviderUnavailableError);
    }
  });

  it('maps a network failure or timeout to unavailable', async () => {
    const { http } = stubFetch(() => Promise.reject(new TypeError('fetch failed')));
    await expect(adapter(http).send(sms)).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it('maps other non-2xx answers to a rejection with a short code (http_<status>)', async () => {
    const { http } = stubFetch(() => json({ errors: [{ code: '40008' }] }, 422));
    await expect(adapter(http).send(waTemplate)).rejects.toBeInstanceOf(ProviderRejectedError);
    await expect(adapter(http).send(waTemplate)).rejects.toMatchObject({ code: 'http_422' });
  });

  it('refuses a 200 answer with no data.id (no_message_id), so nothing is recorded as sent', async () => {
    const { http } = stubFetch(() => json({ data: {} }));
    await expect(adapter(http).send(sms)).rejects.toMatchObject({ code: 'no_message_id' });
  });

  it('never puts the body or the API key into an error', async () => {
    const attempts = [
      stubFetch(() => json({ errors: [{ detail: `echo ${BODY_MARKER} ${KEY}` }] }, 400)),
      stubFetch(() => Promise.reject(new Error(`boom ${BODY_MARKER} ${KEY}`))),
      stubFetch(() => json({ data: {} })),
    ];
    for (const { http } of attempts) {
      const err = await adapter(http)
        .send(sms)
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(Error);
      const text = `${(err as Error).name} ${(err as Error).message} ${(err as { code?: string }).code ?? ''}`;
      expect(text).not.toContain(BODY_MARKER);
      expect(text).not.toContain(KEY);
    }
  });
});
