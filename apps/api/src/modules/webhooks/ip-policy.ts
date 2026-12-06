/**
 * Which addresses a customer-configured webhook may connect to (Sprint 11, task 6.8 D5). Pure functions, no I/O.
 *
 * The rule is default-deny: an IPv4 address must be outside every listed special-use range, and an IPv6 address must be
 * global unicast (2000::/3) and outside the listed ranges. Anything that does not parse is refused. IPv4-mapped,
 * IPv4-compatible, NAT64 and 6to4 forms are refused outright, whatever they embed, because no DNS answer needs them and
 * each one is a route around the IPv4 list.
 */
import { isIP, isIPv4 } from 'node:net';

type Cidr = readonly [address: string, bits: number];

/** IPv4 special-use ranges (RFC 6890 and the cloud metadata addresses that live inside them). */
const IPV4_BLOCKED: readonly Cidr[] = [
  ['0.0.0.0', 8], // this network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT (includes the Alibaba metadata address)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (includes 169.254.169.254, AWS/GCP/Azure metadata)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments (includes 192.0.0.192, Oracle metadata)
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // deprecated 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, and the broadcast address
];

/** IPv6 ranges that sit inside 2000::/3 but are not routable on the public internet. */
const IPV6_BLOCKED: readonly Cidr[] = [
  ['2001::', 32], // Teredo (tunnels an IPv4 address)
  ['2001:db8::', 32], // documentation
  ['2001:10::', 28], // ORCHID (deprecated)
  ['2001:20::', 28], // ORCHIDv2
  ['2001:2::', 48], // benchmarking
  ['2002::', 16], // 6to4 (tunnels an IPv4 address)
  ['3fff::', 20], // documentation (RFC 9637)
];

const IPV6_GLOBAL_UNICAST: Cidr = ['2000::', 3];
const IPV6_UNSPECIFIED_PREFIX: Cidr = ['::', 96]; // covers :: and ::1 and every IPv4-compatible form
const IPV6_MAPPED_PREFIX: Cidr = ['::ffff:0:0', 96];

/** Parses dotted IPv4 to a 32-bit number, or null. Only canonical text is accepted (`isIPv4` rejects leading zeros). */
function ipv4ToNumber(address: string): number | null {
  if (!isIPv4(address)) return null;
  const [a, b, c, d] = address.split('.').map(Number) as [number, number, number, number];
  return a * 2 ** 24 + b * 2 ** 16 + c * 2 ** 8 + d;
}

function inIpv4Range(ip: number, [base, bits]: Cidr): boolean {
  const size = 2 ** (32 - bits);
  return Math.floor(ip / size) === Math.floor((ipv4ToNumber(base) ?? 0) / size);
}

/**
 * Parses an IPv6 address to its 16 bytes, or null. Accepts `::` compression and a dotted IPv4 tail; refuses zone ids
 * (`%eth0`) and anything malformed, so a string the parser does not understand is never classified as public.
 */
export function parseIpv6(text: string): Uint8Array | null {
  if (text.length === 0 || !/^[0-9a-fA-F:.]+$/.test(text)) return null;

  let head = text;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4ToNumber(tail);
    if (v4 === null) return null;
    const hi = Math.floor(v4 / 65536);
    const lo = v4 % 65536;
    head = `${text.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }

  const parts = head.split('::');
  if (parts.length > 2) return null;
  const groups = (s: string): number[] | null => {
    if (s === '') return [];
    const out: number[] = [];
    for (const p of s.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };

  let all: number[];
  if (parts.length === 2) {
    const left = groups(parts[0]!);
    const right = groups(parts[1]!);
    if (left === null || right === null) return null;
    const fill = 8 - left.length - right.length;
    if (fill < 1) return null;
    all = [...left, ...new Array<number>(fill).fill(0), ...right];
  } else {
    const whole = groups(head);
    if (whole === null || whole.length !== 8) return null;
    all = whole;
  }

  const bytes = new Uint8Array(16);
  all.forEach((g, i) => {
    bytes[2 * i] = g >> 8;
    bytes[2 * i + 1] = g & 0xff;
  });
  return bytes;
}

/** True when the first `bits` bits of `bytes` equal those of `prefix`. */
function matchesPrefix(bytes: Uint8Array, prefix: Uint8Array, bits: number): boolean {
  const full = Math.floor(bits / 8);
  for (let i = 0; i < full; i++) if (bytes[i] !== prefix[i]) return false;
  const rem = bits % 8;
  if (rem === 0) return true;
  const mask = (0xff << (8 - rem)) & 0xff;
  return ((bytes[full] ?? 0) & mask) === ((prefix[full] ?? 0) & mask);
}

const v6Cidr = (c: Cidr): [Uint8Array, number] => [parseIpv6(c[0]) ?? new Uint8Array(16), c[1]];
const V6_BLOCKED = IPV6_BLOCKED.map(v6Cidr);
const V6_GLOBAL = v6Cidr(IPV6_GLOBAL_UNICAST);
const V6_UNSPECIFIED = v6Cidr(IPV6_UNSPECIFIED_PREFIX);
const V6_MAPPED = v6Cidr(IPV6_MAPPED_PREFIX);

function isPublicIpv4(address: string): boolean {
  const ip = ipv4ToNumber(address);
  if (ip === null) return false;
  return !IPV4_BLOCKED.some((c) => inIpv4Range(ip, c));
}

function isPublicIpv6(address: string): boolean {
  const bytes = parseIpv6(address);
  if (bytes === null) return false;
  if (matchesPrefix(bytes, V6_UNSPECIFIED[0], V6_UNSPECIFIED[1])) return false;
  if (matchesPrefix(bytes, V6_MAPPED[0], V6_MAPPED[1])) return false;
  if (!matchesPrefix(bytes, V6_GLOBAL[0], V6_GLOBAL[1])) return false;
  return !V6_BLOCKED.some(([prefix, bits]) => matchesPrefix(bytes, prefix, bits));
}

/**
 * True only for an address a webhook may connect to. Anything else, including text that is not an IP address at all,
 * is false (fail closed).
 */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family === 6) return isPublicIpv6(address);
  return false;
}
