// Toll-fraud guard for the PSTN trunk: which numbers the platform may dial (routing/outbound-destination-policy.ts).
import { describe, expect, it } from 'vitest';
import { decideOutboundDestination, parseExtraPrefixes } from '../../src/modules/routing/outbound-destination-policy.js';

describe('decideOutboundDestination', () => {
  it('allows an ordinary US or Canadian number', () => {
    expect(decideOutboundDestination('+16507107373')).toEqual({ allowed: true });
    expect(decideOutboundDestination('+14165550123')).toEqual({ allowed: true });
  });

  it('refuses premium and toll-free numbers', () => {
    for (const n of ['+19005550100', '+19765550100', '+18005550100', '+18335550100', '+18885550100']) {
      expect(decideOutboundDestination(n)).toEqual({ allowed: false, reason: 'premium_or_special' });
    }
  });

  it('refuses N11 service codes as the exchange', () => {
    expect(decideOutboundDestination('+12125112345')).toEqual({ allowed: false, reason: 'premium_or_special' });
  });

  it('refuses fraud-prone Caribbean area codes', () => {
    expect(decideOutboundDestination('+18095550100')).toEqual({ allowed: false, reason: 'country_not_allowed' });
    expect(decideOutboundDestination('+18765550100')).toEqual({ allowed: false, reason: 'country_not_allowed' });
  });

  it('refuses every other country by default, including Jordan', () => {
    expect(decideOutboundDestination('+962791234567')).toEqual({ allowed: false, reason: 'country_not_allowed' });
    expect(decideOutboundDestination('+447700900123')).toEqual({ allowed: false, reason: 'country_not_allowed' });
  });

  it('allows a country only when the operator has opened its prefix', () => {
    expect(decideOutboundDestination('+962791234567', ['+962'])).toEqual({ allowed: true });
    expect(decideOutboundDestination('+447700900123', ['+962'])).toEqual({ allowed: false, reason: 'country_not_allowed' });
  });

  it('refuses malformed input, including a 0 after the country code and a bare national number', () => {
    for (const n of ['', '16507107373', '+0165071073', '+1234', 'tel:+16507107373', '+1 650 710 7373']) {
      expect(decideOutboundDestination(n)).toEqual({ allowed: false, reason: 'malformed' });
    }
  });
});

describe('parseExtraPrefixes', () => {
  it('keeps only well-formed country prefixes', () => {
    expect(parseExtraPrefixes('+962, +44,bogus, 962,+,+1234567')).toEqual(['+962', '+44']);
    expect(parseExtraPrefixes(undefined)).toEqual([]);
  });
});
