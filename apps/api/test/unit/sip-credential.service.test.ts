// Spec 20 §10.2 SipCredentialService (U) — pure ephemeral SIP + TURN credentials (D7), as amended by spec 21:
// D5 (TURN has its own TTL), D2 (issued SIP expiry is max(now+ttl, cutoff+1)) and the §6 response shape
// (`turnExpiresAt`, `refreshAt` at 80 % of the SIP TTL).
//
// CONTRACT (QA, Sprint 3) for WP3, extending the Sprint 2 one:
//   apps/api/src/modules/telephony/sip-credential.service.ts exports
//     class SipCredentialService {
//       constructor(options: { kamailioAuthSecret: string; turnAuthSecret: string; ttlSeconds: number;
//                              turnTtlSeconds: number; sipDomain: string; wssUrl: string; turnUrls: string[] })
//       issue(sipUser: string, now: Date, cutoff?: number | null): TelephonyCredentialsResponse
//     }
//   - `cutoff` is the Revocation Cutoff read from Redis by the caller (CredentialIssuer), unix seconds, or null.
//   - SIP expiry = max(floor(now)+ttlSeconds, cutoff+1); TURN expiry = floor(now)+turnTtlSeconds (cutoff ignored).
//   - refreshAt = floor(now) + floor(0.8 * ttlSeconds), as ISO-8601.
//   No I/O, no clock reads.
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SipCredentialService } from '../../src/modules/telephony/sip-credential.service.js';

const KAM = 'azid-kat-kamailio-secret-0123456789abcdef';
const TURN = 'azid-kat-turn-secret-fedcba9876543210-xyz';
const URLS = ['turn:127.0.0.1:3478?transport=udp', 'turn:127.0.0.1:3478?transport=tcp', 'turns:localhost:5349?transport=tcp'];

type Ctor = new (o: {
  kamailioAuthSecret: string;
  turnAuthSecret: string;
  ttlSeconds: number;
  turnTtlSeconds: number;
  sipDomain: string;
  wssUrl: string;
  turnUrls: string[];
}) => { issue(sipUser: string, now: Date, cutoff?: number | null): Record<string, unknown> };

interface Issued {
  sip: { username: string; password: string; uri: string; wsServer: string; realm: string };
  turn: { urls: string[]; username: string; credential: string };
  ttlSeconds: number;
  expiresAt: string;
  turnExpiresAt: string;
  refreshAt: string;
}

function make(ttlSeconds = 43200, turnTtlSeconds = 43200) {
  const C = SipCredentialService as unknown as Ctor;
  return new C({
    kamailioAuthSecret: KAM,
    turnAuthSecret: TURN,
    ttlSeconds,
    turnTtlSeconds,
    sipDomain: 'azidtalk.local',
    wssUrl: 'wss://localhost:7443',
    turnUrls: URLS,
  });
}

// 1764000000 - 43200
const NOW = new Date(1_763_956_800_000);
const NOW_S = 1_763_956_800;

const expiryOf = (username: string) => Number(username.split(':')[0]);

describe('2 SipCredentialService', () => {
  it('known-answer HMAC-SHA1 vector, base64', () => {
    // Independently computed with `openssl dgst -sha1 -hmac <secret>` over "1764000000:devtest-1001":
    //   kamailio: 3ede56bf3f50d8147dbdf0414eff005f5ba00161   turn: 7a322fd23d8c13b135c336485204b72ab3053b5a
    expect(Buffer.from('3ede56bf3f50d8147dbdf0414eff005f5ba00161', 'hex').toString('base64')).toBe('Pt5Wvz9Q2BR9vfBBTv8AX1ugAWE=');
    const out = make().issue('devtest-1001', NOW) as unknown as Issued;
    expect(out.sip.username).toBe('1764000000:devtest-1001');
    expect(out.sip.password).toBe('Pt5Wvz9Q2BR9vfBBTv8AX1ugAWE=');
    expect(out.turn.credential).toBe('ejIv0j2ME7E1wzZIUgS3KrMFO1o=');
  });

  it('username is `<now+ttl>:<sipUser>`', () => {
    for (const [ttl, nowMs] of [
      [43200, 1_763_956_800_000],
      [60, 1_763_956_800_999], // sub-second part is floored
      [86400, 1_700_000_000_000],
    ] as const) {
      const out = make(ttl).issue('devother-1002', new Date(nowMs)) as unknown as Issued;
      const expiry = Math.floor(nowMs / 1000) + ttl;
      expect(out.sip.username).toBe(`${expiry}:devother-1002`);
      expect(out.ttlSeconds).toBe(ttl);
      expect(out.expiresAt).toBe(new Date(expiry * 1000).toISOString());
      expect(out.sip.password).toBe(createHmac('sha1', KAM).update(out.sip.username).digest('base64'));
    }
  });

  it('TURN and SIP use different secrets', () => {
    const out = make().issue('devtest-1001', NOW) as unknown as Issued;
    expect(out.turn.credential).toBe(createHmac('sha1', TURN).update(out.turn.username).digest('base64'));
    expect(out.turn.credential).not.toBe(out.sip.password);
    expect(out.sip.password).not.toBe(createHmac('sha1', TURN).update(out.sip.username).digest('base64'));
  });

  // Spec 21 D5 supersedes Sprint 2's "SIP and TURN expiries are equal".
  it('3: SIP and TURN TTLs are independent (D5)', () => {
    const out = make(3600, 43200).issue('devtest-1002', NOW) as unknown as Issued;
    expect(expiryOf(out.sip.username)).toBe(NOW_S + 3600);
    expect(expiryOf(out.turn.username)).toBe(NOW_S + 43200);
    expect(out.turn.username).toBe(`${NOW_S + 43200}:devtest-1002`);
    expect(out.turn.credential).toBe(createHmac('sha1', TURN).update(out.turn.username).digest('base64'));
    expect(out.expiresAt).toBe(new Date((NOW_S + 3600) * 1000).toISOString());
    expect(out.turnExpiresAt).toBe(new Date((NOW_S + 43200) * 1000).toISOString());
    // Control: equal TTLs give equal usernames (so the difference above comes from the TTLs, not from elsewhere).
    const same = make(600, 600).issue('devtest-1002', NOW) as unknown as Issued;
    expect(same.turn.username).toBe(same.sip.username);
  });

  it('3: `refreshAt` is 80 % of the SIP TTL after issue', () => {
    for (const ttl of [3600, 90, 43200]) {
      const out = make(ttl, 43200).issue('devtest-1001', NOW) as unknown as Issued;
      expect(out.refreshAt, String(ttl)).toBe(new Date((NOW_S + Math.floor(ttl * 0.8)) * 1000).toISOString());
      expect(Date.parse(out.refreshAt)).toBeLessThan(Date.parse(out.expiresAt));
    }
  });

  describe('3: revocation cutoff (D1, D2)', () => {
    it('no cutoff (null or omitted) -> expiry is now+ttl', () => {
      const svc = make(3600);
      expect(expiryOf((svc.issue('devtest-1001', NOW) as unknown as Issued).sip.username)).toBe(NOW_S + 3600);
      expect(expiryOf((svc.issue('devtest-1001', NOW, null) as unknown as Issued).sip.username)).toBe(NOW_S + 3600);
    });

    it('a cutoff set in the same second (logout then login) -> issued expiry is strictly greater than the cutoff', () => {
      // revoke at NOW: cutoff = NOW + ttl. A credential issued in the same second would get exactly NOW + ttl,
      // which Kamailio rejects (`expiry <= cutoff`). D2: max(now+ttl, cutoff+1).
      const cutoff = NOW_S + 3600;
      const out = make(3600).issue('devtest-1001', NOW, cutoff) as unknown as Issued;
      expect(expiryOf(out.sip.username)).toBe(cutoff + 1);
      expect(expiryOf(out.sip.username)).toBeGreaterThan(cutoff);
      expect(out.sip.password).toBe(createHmac('sha1', KAM).update(out.sip.username).digest('base64'));
      expect(out.expiresAt).toBe(new Date((cutoff + 1) * 1000).toISOString());
    });

    it('an old cutoff (in the past or well below now+ttl) does not change the expiry', () => {
      for (const cutoff of [1, NOW_S - 10, NOW_S + 100]) {
        const out = make(3600).issue('devtest-1001', NOW, cutoff) as unknown as Issued;
        expect(expiryOf(out.sip.username), String(cutoff)).toBe(NOW_S + 3600);
      }
    });

    it('a cutoff later than now+ttl (a longer TTL was configured at revoke time) -> cutoff+1', () => {
      const cutoff = NOW_S + 43200;
      const out = make(3600).issue('devtest-1001', NOW, cutoff) as unknown as Issued;
      expect(expiryOf(out.sip.username)).toBe(cutoff + 1);
    });

    it('the cutoff never moves the TURN expiry', () => {
      const out = make(3600, 43200).issue('devtest-1001', NOW, NOW_S + 3600) as unknown as Issued;
      expect(expiryOf(out.turn.username)).toBe(NOW_S + 43200);
    });
  });

  it('returns exactly the spec 21 §6 shape, and is pure (same input -> same output)', () => {
    const svc = make();
    const a = svc.issue('devtest-1001', NOW);
    const b = svc.issue('devtest-1001', NOW);
    expect(a).toEqual(b);
    expect(a).toEqual({
      sip: {
        username: '1764000000:devtest-1001',
        password: 'Pt5Wvz9Q2BR9vfBBTv8AX1ugAWE=',
        uri: 'sip:devtest-1001@azidtalk.local',
        wsServer: 'wss://localhost:7443',
        realm: 'azidtalk.local',
      },
      turn: { urls: URLS, username: '1764000000:devtest-1001', credential: 'ejIv0j2ME7E1wzZIUgS3KrMFO1o=' },
      ttlSeconds: 43200,
      expiresAt: '2025-11-24T16:00:00.000Z',
      turnExpiresAt: '2025-11-24T16:00:00.000Z',
      refreshAt: '2025-11-24T13:36:00.000Z',
    });
  });
});
