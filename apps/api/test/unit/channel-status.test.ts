import { describe, expect, it } from 'vitest';
import { channelStatus } from '../../src/modules/messaging/channel-status.js';

describe('channelStatus (WhatsApp readiness, names only)', () => {
  it('reports disabled when the provider switch is off', () => {
    expect(channelStatus({})).toEqual({
      whatsapp: { provider: 'disabled', configured: false, missing: ['MESSAGING_WHATSAPP_PROVIDER'] },
    });
  });
  it('lists the missing Meta settings by name', () => {
    const s = channelStatus({ MESSAGING_WHATSAPP_PROVIDER: 'meta', META_WHATSAPP_PHONE_NUMBER_ID: '123' });
    expect(s.whatsapp).toEqual({ provider: 'meta', configured: false, missing: ['META_WHATSAPP_ACCESS_TOKEN'] });
  });
  it('is configured when both settings are present, and never returns their values', () => {
    const s = channelStatus({ MESSAGING_WHATSAPP_PROVIDER: 'meta', META_WHATSAPP_ACCESS_TOKEN: 'secret-token', META_WHATSAPP_PHONE_NUMBER_ID: '123' });
    expect(s.whatsapp.configured).toBe(true);
    expect(JSON.stringify(s)).not.toContain('secret-token');
  });
});
