// Sprint 12 / vault 43: the Telnyx SIP gateway. The FreeSWITCH files are read from disk and checked as text: a strict
// well-formedness check (one root, nested tags, quoted attributes, no `--` in comments, valid entities), the gateway name
// against the closed PSTN list, the env-set variables, and no literal secret. No network, no FreeSWITCH, no carrier.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { EslCommands, PSTN_GATEWAYS, asVerifiedDid, type PstnGateway } from '../../src/modules/telephony/esl/esl-commands.js';
import { DEFAULT_PSTN_GATEWAY, selectPstnGateway } from '../../src/modules/dialer/dialer.service.js';

const CONF = fileURLToPath(new URL('../../../../infra/freeswitch/conf/', import.meta.url));
const TELNYX_XML = `${CONF}sip_profiles/telnyx-gateway.xml`;
const VONAGE_XML = `${CONF}sip_profiles/vonage-gateway.xml`;
const VARS_XML = `${CONF}vars.xml`;

const read = (path: string): string => readFileSync(path, 'utf8');

const BOM = new RegExp('^\\u' + 'FEFF');
const ENTITY_OK = /^&(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);/;
/** One start/end/self-closing tag, or one comment. Attributes are `name="value"` with no `<` in the value. */
const MARKUP = /<!--([\s\S]*?)-->|<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[A-Za-z_][\w.:-]*\s*=\s*"[^"<]*")*)\s*(\/?)>/y;
const ATTR = /([A-Za-z_][\w.:-]*)\s*=\s*"([^"<]*)"/g;

/**
 * A strict, dependency-free XML well-formedness check for the subset these files use. Returns the first problem, or null.
 * It is not a full XML parser: no DTD, no CDATA, no processing instructions after the declaration.
 */
function xmlProblem(source: string): string | null {
  const xml = source.replace(BOM, '').replace(/^<\?xml[^?]*\?>\s*/, '');
  const stack: string[] = [];
  let roots = 0;
  let i = 0;
  while (i < xml.length) {
    if (xml[i] !== '<') {
      const lt = xml.indexOf('<', i);
      const next = lt === -1 ? xml.length : lt;
      const text = xml.slice(i, next);
      for (let amp = text.indexOf('&'); amp !== -1; amp = text.indexOf('&', amp + 1)) {
        if (!ENTITY_OK.test(text.slice(amp))) return `bare "&" at ${i + amp}`;
      }
      if (stack.length === 0 && text.trim() !== '') return `text outside the root at ${i}`;
      i = next;
      continue;
    }
    MARKUP.lastIndex = i;
    const m = MARKUP.exec(xml);
    if (!m) return `malformed markup at ${i}`;
    if (m[1] !== undefined) {
      if (m[1].includes('--')) return `"--" inside a comment at ${i}`;
      i = MARKUP.lastIndex;
      continue;
    }
    const [, , closing, name, attrs, selfClosing] = m;
    if (closing === '/') {
      if (stack.pop() !== name) return `end tag </${name}> does not match at ${i}`;
    } else {
      if (stack.length === 0 && ++roots > 1) return `second root element <${name}> at ${i}`;
      const seen = new Set<string>();
      for (const a of (attrs ?? '').matchAll(ATTR)) {
        if (seen.has(a[1]!)) return `duplicate attribute ${a[1]} on <${name}>`;
        seen.add(a[1]!);
        for (let amp = a[2]!.indexOf('&'); amp !== -1; amp = a[2]!.indexOf('&', amp + 1)) {
          if (!ENTITY_OK.test(a[2]!.slice(amp))) return `bare "&" in attribute ${a[1]} at ${i}`;
        }
      }
      if (selfClosing !== '/') stack.push(name!);
    }
    i = MARKUP.lastIndex;
  }
  if (stack.length > 0) return `unclosed <${stack[stack.length - 1]}>`;
  if (roots !== 1) return `expected one root element, found ${roots}`;
  return null;
}

/** Every `<param name=... value=.../>` in a file, as name -> value (the last one wins, as in FreeSWITCH). */
function params(source: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of source.matchAll(/<param name="([^"]+)" value="([^"]*)"\/>/g)) out.set(m[1]!, m[2]!);
  return out;
}

const gatewayNames = (source: string): string[] => [...source.matchAll(/<gateway name="([^"]+)"/g)].map((m) => m[1]!);

describe('Telnyx SIP gateway: XML well-formedness (Sprint 12 / vault 43)', () => {
  it('the Telnyx profile is well-formed XML', () => {
    expect(xmlProblem(read(TELNYX_XML))).toBeNull();
  });

  it('vars.xml is still well-formed after the Telnyx block is added', () => {
    expect(xmlProblem(read(VARS_XML))).toBeNull();
  });

  it('the Vonage profile is still well-formed (unchanged by this sprint item)', () => {
    expect(xmlProblem(read(VONAGE_XML))).toBeNull();
  });

  it('the checker rejects what it claims to reject (so a pass means something)', () => {
    expect(xmlProblem('<profile name="x"><gateways></profile>')).toMatch(/does not match/);
    expect(xmlProblem('<profile name="x"><param name="a" value="b&c"/></profile>')).toMatch(/bare "&"/);
    expect(xmlProblem('<profile name="x"><!-- a -- b --></profile>')).toMatch(/"--" inside a comment/);
    expect(xmlProblem('<profile name="x"><param name="a" value="1" name="b"/></profile>')).toMatch(/duplicate attribute/);
    expect(xmlProblem('<a/><b/>')).toMatch(/second root/);
    expect(xmlProblem('<profile name="x">')).toMatch(/unclosed/);
    expect(xmlProblem('<profile name="x"><param name="a" value="<b"/></profile>')).toMatch(/malformed markup/);
    expect(xmlProblem('<profile name="x"/>')).toBeNull();
  });
});

describe('Telnyx SIP gateway: profile contents', () => {
  const xml = read(TELNYX_XML);
  const p = params(xml);

  it('the gateway is named telnyx, and that name is on the closed PSTN list', () => {
    expect(gatewayNames(xml)).toEqual(['telnyx']);
    expect(PSTN_GATEWAYS).toContain('telnyx');
    expect(gatewayNames(xml).every((n) => (PSTN_GATEWAYS as readonly string[]).includes(n))).toBe(true);
  });

  it('every gateway named in the Vonage profile is on the closed list too', () => {
    expect(gatewayNames(read(VONAGE_XML))).toEqual(['vonage']);
    expect(PSTN_GATEWAYS).toContain('vonage');
  });

  it('host, username and password are env-set variables, never a literal value', () => {
    expect(p.get('realm')).toBe('$${telnyx_sip_host}');
    expect(p.get('proxy')!.startsWith('$${telnyx_sip_host}')).toBe(true);
    expect(p.get('username')).toBe('$${telnyx_sip_username}');
    expect(p.get('password')).toBe('$${telnyx_sip_password}');
  });

  it('signals sip.telnyx.com over TLS on 5061 (the port Telnyx documents for TLS), with TLS 1.2', () => {
    expect(p.get('proxy')).toBe('$${telnyx_sip_host}:5061;transport=tls');
    expect(p.get('tls')).toBe('true');
    expect(p.get('tls-version')).toBe('tlsv1.2');
  });

  it('uses credential authentication with TLS registration for inbound DID delivery', () => {
    expect(p.get('register')).toBe('true');
    expect(p.get('register-transport')).toBe('tls');
    expect(p.get('disable-register')).toBe('false');
  });

  it('puts the caller ID (the tenant DID) in the From user', () => {
    expect(p.get('caller-id-in-from')).toBe('true');
  });

  it('refuses unauthenticated inbound INVITEs (auth-calls on, no directory users)', () => {
    expect(p.get('auth-calls')).toBe('true');
    expect(xml).not.toMatch(/<user\s/);
  });

  it('uses its own listener ports, not the internal, external or Vonage ports', () => {
    const port = p.get('sip-port');
    expect(port).toBe('5091');
    const vonagePort = params(read(VONAGE_XML)).get('sip-port');
    for (const taken of ['5060', '5080', vonagePort!]) expect(port).not.toBe(taken);
  });

  it('carries no literal secret: every credential-like or address-like value is an env-set reference', () => {
    for (const name of ['username', 'password', 'realm', 'proxy', 'from-domain']) {
      const v = p.get(name);
      if (v !== undefined) expect(v).toContain('$${');
    }
  });
});

describe('Telnyx SIP gateway: vars.xml env-set variables', () => {
  const vars = read(VARS_XML);

  it('reads TELNYX_SIP_HOST, TELNYX_SIP_USERNAME and TELNYX_SIP_PASSWORD from the environment', () => {
    expect(vars).toContain('<X-PRE-PROCESS cmd="env-set" data="telnyx_sip_host=$TELNYX_SIP_HOST"/>');
    expect(vars).toContain('<X-PRE-PROCESS cmd="env-set" data="telnyx_sip_username=$TELNYX_SIP_USERNAME"/>');
    expect(vars).toContain('<X-PRE-PROCESS cmd="env-set" data="telnyx_sip_password=$TELNYX_SIP_PASSWORD"/>');
  });

  it('the host defaults to the unroutable sentinel, and the username and password default to empty', () => {
    expect(vars).toContain('<X-PRE-PROCESS cmd="set" data="telnyx_sip_host=unconfigured.invalid"/>');
    expect(vars).toContain('<X-PRE-PROCESS cmd="set" data="telnyx_sip_username="/>');
    expect(vars).toContain('<X-PRE-PROCESS cmd="set" data="telnyx_sip_password="/>');
  });

  it('each default is set before its env-set, so an unset environment variable keeps the default', () => {
    for (const name of ['telnyx_sip_host', 'telnyx_sip_username', 'telnyx_sip_password']) {
      const def = vars.indexOf(`cmd="set" data="${name}=`);
      const env = vars.indexOf(`cmd="env-set" data="${name}=$`);
      expect(def).toBeGreaterThan(-1);
      expect(env).toBeGreaterThan(def);
    }
  });

  it('no literal Telnyx value is assigned: every env-set Telnyx line takes a $ENV reference', () => {
    const lines = vars.split('\n').filter((l) => l.includes('telnyx_sip_') && l.includes('env-set'));
    expect(lines).toHaveLength(3);
    for (const l of lines) expect(l).toMatch(/data="telnyx_sip_\w+=\$[A-Z_]+"/);
  });
});

describe('Telnyx gateway: closed gateway list and default (vault 43)', () => {
  it('telnyx is the default, and vonage is still a member of the list', () => {
    expect(DEFAULT_PSTN_GATEWAY).toBe('telnyx');
    expect(PSTN_GATEWAYS).toEqual(['telnyx', 'vonage']);
  });

  it('an unset or empty PSTN_GATEWAY resolves to telnyx', () => {
    expect(selectPstnGateway(undefined)).toBe('telnyx');
    expect(selectPstnGateway('')).toBe('telnyx');
  });

  it('a listed name is accepted, including vonage (kept, not the default)', () => {
    expect(selectPstnGateway('vonage')).toBe('vonage');
    expect(selectPstnGateway('telnyx')).toBe('telnyx');
  });

  it('a name that is not on the list is refused (fail closed), and the message names the allowed values only', () => {
    for (const bad of ['sofia', 'Telnyx', 'telnyx ', 'telnyx}', 'vonage/evil', 'sip:attacker@evil.example']) {
      let thrown: unknown = null;
      try {
        selectPstnGateway(bad);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe(`PSTN_GATEWAY must be one of: ${PSTN_GATEWAYS.join(', ')}`);
      expect((thrown as Error).message).not.toContain(bad);
    }
  });

  it('EslCommands refuses a gateway name that is not on the list, and nothing reaches FreeSWITCH', async () => {
    const api = vi.fn<(node: string, command: string) => Promise<string>>(async () => '+OK');
    const bgapi = vi.fn<(node: string, command: string) => Promise<string>>(async () => '+OK Job-UUID: 1');
    const commands = new EslCommands({ api, bgapi });
    const base = {
      tenantSlug: 'devtest',
      sipUser: 'devtest-1001',
      destination: '+15551230001',
      callerId: asVerifiedDid('+15557654321'),
      callId: '7f9c2a41-3b5e-4d6f-8a1b-0c2d3e4f5a6b',
    };
    for (const bad of ['sip-evil', 'telnyx-evil', 'telnyx}sofia/evil', '']) {
      const gateway = bad as PstnGateway;
      await expect(commands.originateToNumber('127.0.0.1:8021', { ...base, gateway })).rejects.toBeInstanceOf(TypeError);
    }
    expect(bgapi).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalled();
  });

  it('EslCommands sends the telnyx gateway by its closed-list name', async () => {
    const api = vi.fn<(node: string, command: string) => Promise<string>>(async () => '+OK');
    const bgapi = vi.fn<(node: string, command: string) => Promise<string>>(async () => '+OK Job-UUID: 1');
    const commands = new EslCommands({ api, bgapi });
    await commands.originateToNumber('127.0.0.1:8021', {
      tenantSlug: 'devtest',
      sipUser: 'devtest-1001',
      gateway: 'telnyx',
      destination: '+15551230001',
      callerId: asVerifiedDid('+15557654321'),
      callId: '7f9c2a41-3b5e-4d6f-8a1b-0c2d3e4f5a6b',
    });
    expect(String(bgapi.mock.calls[0]![1])).toContain('sofia/gateway/telnyx/+15551230001');
  });
});
