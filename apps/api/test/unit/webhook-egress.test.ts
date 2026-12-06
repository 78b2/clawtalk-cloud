// Sprint 11 (task 6.8 webhook node, D5): the SSRF policy. Every address a customer's URL can reach is classified here, so
// these lists are the contract: a range missing from them is a hole in the egress client.
import { describe, expect, it, vi } from 'vitest';
import { isPublicAddress } from '../../src/modules/webhooks/ip-policy.js';
import { checkWebhookUrl, normalizeAllowedHost } from '../../src/modules/webhooks/webhook-url.js';
import { postWebhookSafely, type EgressDeps } from '../../src/modules/webhooks/webhook-egress.js';

describe('isPublicAddress: IPv4 ranges that are never a webhook target', () => {
  it.each([
    ['this network', '0.0.0.0'],
    ['this network, top of /8', '0.255.255.255'],
    ['private 10/8', '10.0.0.1'],
    ['private 10/8, top', '10.255.255.255'],
    ['CGNAT 100.64/10, bottom', '100.64.0.0'],
    ['CGNAT 100.64/10, top', '100.127.255.255'],
    ['cloud metadata inside CGNAT (Alibaba)', '100.100.100.200'],
    ['loopback', '127.0.0.1'],
    ['loopback, top of /8', '127.255.255.254'],
    ['link-local', '169.254.0.1'],
    ['cloud metadata (AWS, GCP, Azure)', '169.254.169.254'],
    ['link-local, top', '169.254.255.255'],
    ['private 172.16/12, bottom', '172.16.0.0'],
    ['private 172.16/12, top', '172.31.255.255'],
    ['IETF protocol assignments', '192.0.0.1'],
    ['cloud metadata inside 192.0.0.0/24 (Oracle)', '192.0.0.192'],
    ['documentation TEST-NET-1', '192.0.2.1'],
    ['deprecated 6to4 relay anycast', '192.88.99.1'],
    ['private 192.168/16', '192.168.0.1'],
    ['private 192.168/16, top', '192.168.255.255'],
    ['benchmarking 198.18/15, bottom', '198.18.0.1'],
    ['benchmarking 198.18/15, top', '198.19.255.255'],
    ['documentation TEST-NET-2', '198.51.100.7'],
    ['documentation TEST-NET-3', '203.0.113.9'],
    ['multicast bottom', '224.0.0.1'],
    ['multicast top', '239.255.255.255'],
    ['reserved 240/4', '240.0.0.1'],
    ['broadcast', '255.255.255.255'],
  ])('refuses %s (%s)', (_label, address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([
    ['just below CGNAT', '100.63.255.255'],
    ['just above CGNAT', '100.128.0.0'],
    ['just below 172.16/12', '172.15.255.255'],
    ['just above 172.16/12', '172.32.0.0'],
    ['just below 192.168/16', '192.167.255.255'],
    ['just above 192.168/16', '192.169.0.0'],
    ['just below link-local', '169.253.255.255'],
    ['just above link-local', '169.255.0.0'],
    ['outside 192.0.0.0/24', '192.0.1.1'],
    ['just below benchmarking', '198.17.255.255'],
    ['just above benchmarking', '198.20.0.1'],
    ['top of unicast, before multicast', '223.255.255.255'],
    ['public resolver', '8.8.8.8'],
    ['public resolver', '1.1.1.1'],
    ['example.com', '93.184.216.34'],
  ])('accepts %s (%s)', (_label, address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each(['', 'example.com', '1.2.3', '1.2.3.4.5', '256.1.1.1', '010.0.0.1', '0x7f.0.0.1', '127.1', ' 8.8.8.8', '8.8.8.8 ', '8.8.8.8/32'])(
    'fails closed on the malformed %j',
    (address) => {
      expect(isPublicAddress(address)).toBe(false);
    },
  );
});

describe('isPublicAddress: IPv6', () => {
  it.each([
    ['unspecified', '::'],
    ['loopback', '::1'],
    ['IPv4-mapped loopback, dotted', '::ffff:127.0.0.1'],
    ['IPv4-mapped private, dotted', '::ffff:10.0.0.1'],
    ['IPv4-mapped metadata, dotted', '::ffff:169.254.169.254'],
    ['IPv4-mapped PUBLIC address (never used by DNS, refused anyway)', '::ffff:8.8.8.8'],
    ['IPv4-mapped loopback, hex', '::ffff:7f00:1'],
    ['IPv4-mapped metadata, upper-case hex', '::FFFF:A9FE:A9FE'],
    ['IPv4-compatible loopback (deprecated)', '::127.0.0.1'],
    ['IPv4-compatible public (deprecated)', '::8.8.8.8'],
    ['NAT64 embedding 8.8.8.8', '64:ff9b::8.8.8.8'],
    ['NAT64 embedding 10.0.0.1', '64:ff9b::a00:1'],
    ['local-use NAT64', '64:ff9b:1::1'],
    ['6to4 embedding 127.0.0.1', '2002:7f00:1::'],
    ['6to4 embedding 8.8.8.8', '2002:808:808::1'],
    ['6to4 embedding the metadata address', '2002:a9fe:a9fe::1'],
    ['Teredo', '2001:0:4136:e378:8000:63bf:3fff:fdd2'],
    ['ORCHID', '2001:10::1'],
    ['ORCHIDv2', '2001:20::1'],
    ['benchmarking', '2001:2::1'],
    ['documentation 2001:db8::/32', '2001:db8::1'],
    ['documentation 3fff::/20', '3fff::1'],
    ['link-local', 'fe80::1'],
    ['link-local with a zone id', 'fe80::1%eth0'],
    ['unique local fc00::/7', 'fc00::1'],
    ['unique local, AWS IPv6 metadata', 'fd00:ec2::254'],
    ['site-local (deprecated)', 'fec0::1'],
    ['multicast all-nodes', 'ff02::1'],
    ['multicast, low', 'ff00::1'],
    ['discard-only 100::/64', '100::1'],
    ['mapped prefix alone', '::ffff:0:0'],
    ['malformed', '2606:4700::zz11'],
    ['malformed, three ::', '2606::1::2'],
  ])('refuses %s (%s)', (_label, address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([
    ['public resolver (Cloudflare)', '2606:4700:4700::1111'],
    ['public resolver (Google)', '2001:4860:4860::8888'],
    ['full form of a public address', '2606:4700:4700:0:0:0:0:1111'],
    ['upper-case hex', '2A00:1450:4001::200E'],
    ['a public address whose IPv4-looking tail is not a mapped form', '2620:fe::fe'],
  ])('accepts %s (%s)', (_label, address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
});

describe('checkWebhookUrl: scheme, shape, port and host allow-list', () => {
  const allowed = ['crm.example.test'];
  const check = (url: string, extra: { allowHttp?: boolean; allowedHosts?: string[] } = {}) =>
    checkWebhookUrl(url, { allowHttp: extra.allowHttp ?? false, allowedHosts: extra.allowedHosts ?? allowed });

  it('accepts https on the default port for an allow-listed host', () => {
    const res = check('https://crm.example.test/hooks/lookup?x=1');
    expect(res).toMatchObject({ ok: true, hostname: 'crm.example.test', port: 443 });
  });

  it.each([
    ['plain http in production', 'http://crm.example.test/x', 'scheme'],
    ['ftp', 'ftp://crm.example.test/x', 'scheme'],
    ['file', 'file:///etc/passwd', 'scheme'],
    ['javascript', 'javascript:alert(1)', 'scheme'],
    ['credentials in the URL', 'https://user:secret@crm.example.test/', 'credentials'],
    ['username only', 'https://user@crm.example.test/', 'credentials'],
    ['a non-default port', 'https://crm.example.test:8443/', 'port'],
    ['an IPv4 literal', 'https://93.184.216.34/', 'ip_literal'],
    ['an IPv6 literal', 'https://[2606:4700:4700::1111]/', 'ip_literal'],
    ['a metadata literal', 'https://169.254.169.254/latest/meta-data/', 'ip_literal'],
    ['a host not on the list', 'https://other.example.test/', 'host_not_allowed'],
    ['a suffix that is not a subdomain', 'https://evil-crm.example.test/', 'host_not_allowed'],
    ['the list host as a label of another domain', 'https://crm.example.test.evil.test/', 'host_not_allowed'],
    ['localhost', 'https://localhost/', 'host_not_allowed'],
    ['a CR/LF smuggled in the raw string', 'https://crm.example.test/a\r\nX-Injected: 1', 'invalid_url'],
    ['a space in the raw string', 'https://crm.example.test/a b', 'invalid_url'],
    ['not a URL', 'not a url', 'invalid_url'],
    ['an empty string', '', 'invalid_url'],
  ])('refuses %s', (_label, url, reason) => {
    expect(check(url)).toEqual({ ok: false, reason });
  });

  it('refuses a URL over 2048 characters', () => {
    const long = `https://crm.example.test/${'a'.repeat(2100)}`;
    expect(check(long)).toEqual({ ok: false, reason: 'invalid_url' });
  });

  it('an empty allow-list refuses every host (the default)', () => {
    expect(check('https://crm.example.test/', { allowedHosts: [] })).toEqual({ ok: false, reason: 'host_not_allowed' });
  });

  it('plain http is accepted only when the caller allows it (development), on port 80', () => {
    expect(check('http://crm.example.test/x', { allowHttp: true })).toMatchObject({ ok: true, port: 80 });
    expect(check('http://crm.example.test:8080/x', { allowHttp: true })).toEqual({ ok: false, reason: 'port' });
  });

  it('a subdomain of an allowed host is allowed; the list is compared on the normalised host', () => {
    expect(check('https://hooks.crm.example.test/x', { allowedHosts: ['crm.example.test'] })).toMatchObject({ ok: true });
    expect(check('https://CRM.Example.Test/x', { allowedHosts: ['crm.example.test'] })).toMatchObject({ ok: true });
  });
});

describe('normalizeAllowedHost: what an Admin may put on the allow-list', () => {
  it.each([
    ['CRM.Example.Test.', 'crm.example.test'],
    [' crm.example.test ', 'crm.example.test'],
    ['hooks-1.example.test', 'hooks-1.example.test'],
    ['xn--bcher-kva.example', 'xn--bcher-kva.example'],
  ])('keeps %j as %j', (raw, host) => {
    expect(normalizeAllowedHost(raw)).toBe(host);
  });

  it.each([
    ['a wildcard', '*.example.test'],
    ['a URL', 'https://crm.example.test'],
    ['a host with a port', 'crm.example.test:443'],
    ['a path', 'crm.example.test/hooks'],
    ['an IPv4 address', '10.0.0.1'],
    ['an IPv6 address', '[::1]'],
    ['a single label', 'localhost'],
    ['an empty label', 'a..example.test'],
    ['an empty string', ''],
    ['whitespace inside', 'crm example.test'],
  ])('refuses %s (%j)', (_label, raw) => {
    expect(normalizeAllowedHost(raw)).toBeNull();
  });
});

// The policy is a pure function of the resolved address: a DNS answer that is refused never reaches the network.
describe('postWebhookSafely refuses before any connection', () => {
  const base = { url: 'https://crm.example.test/hook', allowedHosts: ['crm.example.test'], allowHttp: false, timeoutMs: 1500, body: '{}' };
  const deps = (over: Partial<EgressDeps> = {}): EgressDeps & { resolve: ReturnType<typeof vi.fn>; transport: ReturnType<typeof vi.fn> } =>
    ({
      resolve: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
      transport: vi.fn(async () => ({ status: 200 })),
      ...over,
    }) as never;

  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '169.254.169.254',
    '100.100.100.200',
    '::1',
    'fe80::1',
    'fd00:ec2::254',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '64:ff9b::a9fe:a9fe',
    '2002:a9fe:a9fe::1',
  ])('a host that resolves to %s is an error and nothing is sent', async (address) => {
    const family: 4 | 6 = address.includes(':') ? 6 : 4;
    const d = deps({ resolve: vi.fn(async () => [{ address, family }]) });
    await expect(postWebhookSafely(base, d)).resolves.toMatchObject({ outcome: 'error', reason: 'blocked_address' });
    expect(d.transport).not.toHaveBeenCalled();
  });

  it('one private address in a mixed answer refuses the whole answer', async () => {
    const d = deps({
      resolve: vi.fn(async () => [
        { address: '93.184.216.34', family: 4 as const },
        { address: '10.0.0.5', family: 4 as const },
      ]),
    });
    await expect(postWebhookSafely(base, d)).resolves.toMatchObject({ outcome: 'error', reason: 'blocked_address' });
    expect(d.transport).not.toHaveBeenCalled();
  });

  it('an empty DNS answer is an error', async () => {
    const d = deps({ resolve: vi.fn(async () => []) });
    await expect(postWebhookSafely(base, d)).resolves.toMatchObject({ outcome: 'error', reason: 'dns' });
    expect(d.transport).not.toHaveBeenCalled();
  });

  it('a DNS failure is an error, never a timeout', async () => {
    const d = deps({ resolve: vi.fn(async () => Promise.reject(new Error('ENOTFOUND'))) });
    await expect(postWebhookSafely(base, d)).resolves.toMatchObject({ outcome: 'error', reason: 'dns' });
  });

  it('a host that is not on the allow-list is refused without a DNS lookup', async () => {
    const d = deps();
    await expect(postWebhookSafely({ ...base, allowedHosts: [] }, d)).resolves.toMatchObject({ outcome: 'error', reason: 'host_not_allowed' });
    expect(d.resolve).not.toHaveBeenCalled();
    expect(d.transport).not.toHaveBeenCalled();
  });

  it('plain http in production is refused without a DNS lookup', async () => {
    const d = deps();
    await expect(postWebhookSafely({ ...base, url: 'http://crm.example.test/hook' }, d)).resolves.toMatchObject({ outcome: 'error', reason: 'scheme' });
    expect(d.resolve).not.toHaveBeenCalled();
  });

  it('a timeout budget outside 500..3000 ms is a programming error, not a silent clamp', async () => {
    const d = deps();
    await expect(postWebhookSafely({ ...base, timeoutMs: 499 }, d)).rejects.toThrow(RangeError);
    await expect(postWebhookSafely({ ...base, timeoutMs: 3001 }, d)).rejects.toThrow(RangeError);
    await expect(postWebhookSafely({ ...base, timeoutMs: 1.5 }, d)).rejects.toThrow(RangeError);
  });
});
