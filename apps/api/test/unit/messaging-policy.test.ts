// Sprint 10: outbound policy. The WhatsApp 24-hour customer-service window, the closed template list, the body limit,
// and the delivery-status state machine. Pure functions, no database.
import { describe, expect, it } from 'vitest';
import { MESSAGE_BODY_MAX_CHARS } from '@azidtalk/shared-types';
import {
  MessagingPolicyError,
  SERVICE_WINDOW_MS,
  canSendFreeText,
  isWithinServiceWindow,
  planOutbound,
} from '../../src/modules/messaging/outbound-policy.js';
import { canAdvanceStatus, providerStatusToMessageStatus, statusPredecessors } from '../../src/modules/messaging/delivery-status.js';

const NOW = new Date('2026-12-03T12:00:00.000Z');
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

async function policyCode(fn: () => unknown): Promise<{ code: string; httpStatus: number }> {
  try {
    fn();
  } catch (e) {
    if (e instanceof MessagingPolicyError) return { code: e.code, httpStatus: e.httpStatus };
    throw e;
  }
  throw new Error('expected a MessagingPolicyError');
}

describe('WhatsApp 24-hour customer-service window (Sprint 10)', () => {
  it('the window is exactly 24 hours', () => {
    expect(SERVICE_WINDOW_MS).toBe(24 * HOUR);
  });

  it('is closed when the customer has never written', () => {
    expect(isWithinServiceWindow(null, NOW)).toBe(false);
  });

  it('is open just inside 24 hours and closed at exactly 24 hours', () => {
    expect(isWithinServiceWindow(ago(24 * HOUR - 1000), NOW)).toBe(true);
    expect(isWithinServiceWindow(ago(24 * HOUR), NOW)).toBe(false);
    expect(isWithinServiceWindow(ago(25 * HOUR), NOW)).toBe(false);
  });

  it('SMS has no window: free text is always allowed', () => {
    expect(canSendFreeText('SMS', null, NOW)).toBe(true);
    expect(canSendFreeText('SMS', ago(72 * HOUR), NOW)).toBe(true);
  });

  it('refuses a free-form WhatsApp message outside the window (409 outside_service_window)', async () => {
    const r = await policyCode(() => planOutbound({ channel: 'WHATSAPP', lastInboundAt: ago(25 * HOUR), now: NOW }, { text: 'hi' }));
    expect(r).toEqual({ code: 'outside_service_window', httpStatus: 409 });
  });

  it('refuses a free-form WhatsApp message when the customer never wrote (no inbound at all)', async () => {
    const r = await policyCode(() => planOutbound({ channel: 'WHATSAPP', lastInboundAt: null, now: NOW }, { text: 'hi' }));
    expect(r.code).toBe('outside_service_window');
  });

  it('allows a free-form WhatsApp message inside the window', () => {
    expect(planOutbound({ channel: 'WHATSAPP', lastInboundAt: ago(2 * HOUR), now: NOW }, { text: 'hi' })).toEqual({
      kind: 'text',
      body: 'hi',
    });
  });

  it('allows a template WhatsApp message outside the window', () => {
    const plan = planOutbound(
      { channel: 'WHATSAPP', lastInboundAt: null, now: NOW },
      { templateId: 'appointment_reminder', variables: ['Ana', 'Monday 9:00'] },
    );
    expect(plan).toEqual({
      kind: 'template',
      templateId: 'appointment_reminder',
      language: 'en_US',
      params: ['Ana', 'Monday 9:00'],
      body: 'Hello Ana, this is a reminder of your appointment on Monday 9:00.',
    });
  });

  it('reports canSendFreeText false for WhatsApp outside the window and true inside it', () => {
    expect(canSendFreeText('WHATSAPP', ago(25 * HOUR), NOW)).toBe(false);
    expect(canSendFreeText('WHATSAPP', ago(HOUR), NOW)).toBe(true);
  });
});

describe('closed WhatsApp template list (Sprint 10)', () => {
  it('refuses a template id that is not on the closed list (400 unknown_template)', async () => {
    const r = await policyCode(() =>
      planOutbound({ channel: 'WHATSAPP', lastInboundAt: null, now: NOW }, { templateId: 'free_text_promo', variables: ['x'] }),
    );
    expect(r).toEqual({ code: 'unknown_template', httpStatus: 400 });
  });

  it('refuses the wrong number of variables (400 template_params)', async () => {
    const tooFew = await policyCode(() =>
      planOutbound({ channel: 'WHATSAPP', lastInboundAt: null, now: NOW }, { templateId: 'appointment_reminder', variables: ['Ana'] }),
    );
    const tooMany = await policyCode(() =>
      planOutbound({ channel: 'WHATSAPP', lastInboundAt: null, now: NOW }, { templateId: 'callback_request', variables: ['Ana', 'x'] }),
    );
    expect(tooFew).toEqual({ code: 'template_params', httpStatus: 400 });
    expect(tooMany).toEqual({ code: 'template_params', httpStatus: 400 });
  });

  it('refuses a variable with a line break or a run of spaces (WhatsApp rejects them)', async () => {
    for (const bad of ['Ana\nBob', 'Ana\tB', 'Ana    B', '   ', '']) {
      const r = await policyCode(() =>
        planOutbound({ channel: 'WHATSAPP', lastInboundAt: null, now: NOW }, { templateId: 'callback_request', variables: [bad] }),
      );
      expect(r.code, JSON.stringify(bad)).toBe('template_params');
    }
  });

  it('refuses a template on an SMS conversation (400 template_not_allowed)', async () => {
    const r = await policyCode(() =>
      planOutbound({ channel: 'SMS', lastInboundAt: null, now: NOW }, { templateId: 'callback_request', variables: ['Ana'] }),
    );
    expect(r).toEqual({ code: 'template_not_allowed', httpStatus: 400 });
  });
});

describe('message body limit (Sprint 10)', () => {
  it('the limit is 1600 characters', () => {
    expect(MESSAGE_BODY_MAX_CHARS).toBe(1600);
  });

  it('accepts exactly 1600 characters and refuses 1601', async () => {
    const ok = 'a'.repeat(1600);
    expect(planOutbound({ channel: 'SMS', lastInboundAt: null, now: NOW }, { text: ok })).toEqual({ kind: 'text', body: ok });
    const r = await policyCode(() => planOutbound({ channel: 'SMS', lastInboundAt: null, now: NOW }, { text: `${ok}a` }));
    expect(r).toEqual({ code: 'body_too_long', httpStatus: 400 });
  });

  it('counts code points, so an emoji is one character', () => {
    const emoji = '😀'.repeat(1600); // 3200 UTF-16 units, 1600 code points
    expect(planOutbound({ channel: 'SMS', lastInboundAt: null, now: NOW }, { text: emoji }).body).toBe(emoji);
  });

  it('refuses an empty body (400 body_empty)', async () => {
    const r = await policyCode(() => planOutbound({ channel: 'SMS', lastInboundAt: null, now: NOW }, { text: '' }));
    expect(r).toEqual({ code: 'body_empty', httpStatus: 400 });
  });
});

describe('delivery status state machine (Sprint 10)', () => {
  it('moves forward: QUEUED -> SENT -> DELIVERED, and QUEUED or SENT -> FAILED', () => {
    expect(canAdvanceStatus('QUEUED', 'SENT')).toBe(true);
    expect(canAdvanceStatus('SENT', 'DELIVERED')).toBe(true);
    expect(canAdvanceStatus('QUEUED', 'FAILED')).toBe(true);
    expect(canAdvanceStatus('SENT', 'FAILED')).toBe(true);
  });

  it('never moves backwards or sideways (an out-of-order callback is ignored)', () => {
    expect(canAdvanceStatus('DELIVERED', 'SENT')).toBe(false);
    expect(canAdvanceStatus('DELIVERED', 'QUEUED')).toBe(false);
    expect(canAdvanceStatus('SENT', 'QUEUED')).toBe(false);
    expect(canAdvanceStatus('SENT', 'SENT')).toBe(false);
  });

  it('DELIVERED and FAILED are terminal', () => {
    expect(canAdvanceStatus('DELIVERED', 'FAILED')).toBe(false);
    expect(canAdvanceStatus('FAILED', 'DELIVERED')).toBe(false);
    expect(canAdvanceStatus('FAILED', 'SENT')).toBe(false);
  });

  it('exposes the predecessor set used by the conditional UPDATE', () => {
    expect(statusPredecessors('SENT')).toEqual(['QUEUED']);
    expect(statusPredecessors('DELIVERED')).toEqual(['QUEUED', 'SENT']);
    expect(statusPredecessors('FAILED')).toEqual(['QUEUED', 'SENT']);
  });

  it('maps provider status words to message statuses', () => {
    expect(providerStatusToMessageStatus('sent')).toBe('SENT');
    expect(providerStatusToMessageStatus('delivered')).toBe('DELIVERED');
    expect(providerStatusToMessageStatus('failed')).toBe('FAILED');
  });
});
