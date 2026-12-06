// Spec 20 §10.1 Repo, config file content and packages (U).
import { existsSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fromRoot, git, readRepoFile, readRepoJson } from '../helpers/repo.js';

/** kamailio.cfg plus all split `infra/kamailio/routes/*.cfg` units without comments. */
function kamailioCode(): string {
  const files = [readRepoFile('infra', 'kamailio', 'kamailio.cfg')];
  const routesDir = fromRoot('infra', 'kamailio', 'routes');
  if (existsSync(routesDir)) {
    for (const f of readdirSync(routesDir)
      .filter((n) => n.endsWith('.cfg'))
      .sort()) {
      files.push(readRepoFile('infra', 'kamailio', 'routes', f));
    }
  }
  return files
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .map((l) => (/^\s*#!/.test(l) ? l : l.replace(/(^|\s)#(?!!).*$/, '').replace(/(^|\s)\/\/.*$/, '')))
    .join('\n');
}

/**
 * Lines of kamailio.cfg with the stack of enclosing preprocessor conditions, e.g. `['ifdef DEV_NAT_EXEMPT']`.
 * `#!else` flips the innermost condition.
 */
function linesWithConditions(): Array<{ line: string; no: number; conds: string[] }> {
  const stack: string[] = [];
  const out: Array<{ line: string; no: number; conds: string[] }> = [];
  kamailioCode()
    .split('\n')
    .forEach((line, i) => {
      const m = /^\s*#!(ifdef|ifndef|else|endif)\b\s*(\S*)/.exec(line);
      if (m) {
        if (m[1] === 'ifdef' || m[1] === 'ifndef') stack.push(`${m[1]} ${m[2]}`);
        else if (m[1] === 'else') {
          const top = stack.pop() ?? '';
          stack.push(top.startsWith('ifdef') ? top.replace('ifdef', 'ifndef') : top.replace('ifndef', 'ifdef'));
        } else stack.pop();
        return;
      }
      out.push({ line, no: i + 1, conds: [...stack] });
    });
  return out;
}

/** Body of a top-level block such as `event_route[xhttp:request] { ... }` (brace-matched). */
function block(code: string, header: RegExp): string {
  const m = header.exec(code);
  if (!m) return '';
  let depth = 0;
  const start = code.indexOf('{', m.index);
  for (let i = start; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}' && --depth === 0) return code.slice(start, i + 1);
  }
  return code.slice(start);
}

describe('2 Repo and env', () => {
  it('`infra/certs/dev/` is gitignored, and no `*.key` is tracked', async () => {
    for (const p of ['infra/certs/dev/dev.key', 'infra/certs/dev/dev.crt', 'infra/certs/dev/']) {
      const r = await git(['check-ignore', '-q', '--no-index', p]);
      expect(r.code, `${p} is not ignored`).toBe(0);
    }
    const tracked = await git(['ls-files', '--cached', '--', '*.key', '*.pem', '**/*.key', '**/*.pem']);
    expect(tracked.code, tracked.stderr).toBe(0);
    expect(tracked.stdout.trim()).toBe('');
  });
});

describe('2 Config file content', () => {
  it('`kamailio.cfg` has no carrier branch', () => {
    const code = kamailioCode();
    expect(code).not.toMatch(/carrier|telnyx|CARRIER_NETS|PSTN/i);
    // D1: the toll-fraud gate replies 403 to everything that isn't WS/WSS or FreeSWITCH.
    expect(code).toMatch(/sl_send_reply\(\s*"403"/);
  });

  it('`kamailio.cfg` has `autheph_check_from` and `remove_hf_re("^X-AZ-")`', () => {
    const code = kamailioCode();
    expect(code).toMatch(/autheph_check_from\s*\(/);
    expect(code).toMatch(/autheph_check\s*\(\s*"?SIP_DOMAIN"?\s*\)|autheph_check\s*\(\s*SIP_DOMAIN\s*\)/);
    expect(code).toContain('remove_hf_re("^X-AZ-")');
    // D13: the tenant header is derived from the authenticated From user only.
    expect(code).toMatch(/append_hf\(\s*"X-AZ-Tenant: \$\(fU\{s\.select,0,-\}\)\\r\\n"\s*\)/);
    // D15 + Spec 21 D1/D3: the F5 revocation lookup reads the cutoff via GET and fails closed on 503.
    // L9: the key is a separate `%s` argument, never interpolated into the command string (an id containing a space
    // or a quote could otherwise add arguments or a second command).
    expect(code).toMatch(/redis_cmd\(\s*"revoke"\s*,\s*"GET %s"\s*,\s*"revoked:\$var\(id\)"\s*,\s*"r"\s*\)/);
    expect(code).not.toMatch(/redis_cmd\([^)]*"[^"]*GET revoked:/);
    expect(code).toMatch(/sl_send_reply\(\s*"503"\s*,\s*"Revocation check unavailable"\s*\)/);
  });

  // Static half of the H1/M2 smoke tests (tests/smoke/kamailio-wss.smoke.test.ts), so a config regression is caught
  // without Docker.
  it('H1: AUTH refuses Proxy-Authorization or several Authorization headers BEFORE any auth check; M2: WS strips identity headers', () => {
    const auth = readRepoFile('infra', 'kamailio', 'routes', 'auth.cfg')
      .split(/\r?\n/)
      .filter((l) => !/^\s*#/.test(l))
      .join('\n');
    const refuse = auth.search(/\$hdrc\(Proxy-Authorization\)\s*>\s*0\s*\|\|\s*\$hdrc\(Authorization\)\s*>\s*1/);
    expect(refuse, 'ambiguous-credentials check').toBeGreaterThan(-1);
    expect(refuse, 'must come before autheph_check').toBeLessThan(auth.search(/autheph_check\s*\(/));
    expect(refuse, 'must come before autheph_www').toBeLessThan(auth.search(/autheph_www\s*\(/));
    expect(auth.slice(refuse, refuse + 400)).toMatch(/sl_send_reply\("403"/);
    // REVOCATION only trusts $aU when it is exactly `<expiry>:<id>`: the user part (`s.select,1,:`) must be the
    // request's id, and the whole $aU must equal `<expiry>:<id>`, both checked before route(REVOCATION).
    const userCheck = auth.search(/\$\(aU\{s\.select,1,:\}\)\s*!=\s*\$var\(id\)/);
    expect(userCheck, '$(aU{s.select,1,:}) != $var(id)').toBeGreaterThan(-1);
    expect(auth).toMatch(/\$aU != \$var\(want\)/);
    expect(userCheck).toBeLessThan(auth.search(/route\(REVOCATION\)/));
    expect(userCheck, 'the credential-header count must come before the username check').toBeGreaterThan(refuse);
    for (const h of ['Authorization', 'Proxy-Authorization']) expect(auth).toContain(`remove_hf("${h}")`);
    const code = kamailioCode();
    for (const h of ['P-Asserted-Identity', 'Remote-Party-ID', 'P-Preferred-Identity']) expect(code).toContain(`remove_hf("${h}")`);
  });

  // L6 static half (live half: kamailio-hardening.smoke.test.ts runs `kamailio -c` with the define combinations).
  it('L6: kamailio.cfg refuses DEV_NAT_EXEMPT together with WITH_ADVERTISE (fatal loadmodule guard), and defines neither itself', () => {
    const cfg = readRepoFile('infra', 'kamailio', 'kamailio.cfg');
    expect(cfg).toMatch(
      /#!ifdef DEV_NAT_EXEMPT\s*\r?\n#!ifdef WITH_ADVERTISE\s*\r?\n(?:#[^\n]*\r?\n)*loadmodule "L6_FATAL_DEV_NAT_EXEMPT_and_WITH_ADVERTISE_must_not_both_be_defined\.so"\s*\r?\n#!endif\s*\r?\n#!endif/,
    );
    // The guard must come before anything the two modes configure (listen sockets, the exemption gateways).
    const guard = cfg.indexOf('L6_FATAL_');
    expect(guard).toBeLessThan(cfg.search(/^listen=/m));
    expect(guard).toBeLessThan(cfg.indexOf('#!define DEV_GW '));
    expect(cfg).not.toMatch(/^#!(define|substdef)\s+(DEV_NAT_EXEMPT|WITH_ADVERTISE)\b/m);
    // Dev turns on only DEV_NAT_EXEMPT; nothing in compose turns on WITH_ADVERTISE.
    const dev = readRepoFile('compose.dev.yaml');
    expect(dev).toMatch(/command:\s*\['-A',\s*'DEV_NAT_EXEMPT'\]/);
    expect(dev + readRepoFile('compose.yaml')).not.toMatch(/WITH_ADVERTISE/);
  });

  it("`kamailio.cfg`'s Origin check uses `WS_ORIGIN`", () => {
    const code = kamailioCode();
    expect(code).toMatch(/^#!defenvs\s+WS_ORIGIN=KAMAILIO_WS_ORIGIN\s*$/m);
    const xhttp = block(code, /event_route\s*\[\s*xhttp:request\s*\]/);
    expect(xhttp, 'event_route[xhttp:request] missing').not.toBe('');
    expect(xhttp).toMatch(/\$hdr\(Origin\)\s*(==|!=)\s*"?WS_ORIGIN"?/);
    expect(xhttp).toMatch(/xhttp_reply\(\s*"403"/);
    expect(xhttp).toMatch(/ws_handle_handshake\s*\(/);
    expect(xhttp).toMatch(/7443/);
  });

  it('`DEV_GW` appears only inside `#!ifdef DEV_NAT_EXEMPT`', () => {
    const lines = linesWithConditions();
    const uses = lines.filter((l) => /\bDEV_GW\b|10\.0\.20\.1(?!\d)/.test(l.line));
    expect(uses.length, 'DEV_GW is never used — the D4 exemption is missing').toBeGreaterThan(0);
    const outside = uses.filter((l) => !l.conds.includes('ifdef DEV_NAT_EXEMPT')).map((l) => `${l.no}: ${l.line.trim()}`);
    expect(outside).toEqual([]);
  });

  it('`kamailio.cfg` loads the §6 module set (no `ipban` module) and defines the ban htables', () => {
    const code = kamailioCode();
    const loaded = [...code.matchAll(/loadmodule\s+"([a-z_]+)(\.so)?"/g)].map((m) => m[1]);
    for (const mod of [
      'tm',
      'sl',
      'rr',
      'pv',
      'maxfwd',
      'textops',
      'siputils',
      'sanity',
      'ctl',
      'xhttp',
      'websocket',
      'tls',
      'auth',
      'auth_ephemeral',
      'usrloc',
      'registrar',
      'nathelper',
      'rtpengine',
      'pike',
      'htable',
      'dispatcher',
      'ndb_redis',
      'sdpops',
    ]) {
      expect(loaded, `loadmodule "${mod}.so"`).toContain(mod);
    }
    expect(loaded, '§14: there is no ipban module').not.toContain('ipban');
    for (const table of [
      'ipban=>size=10;autoexpire=300',
      'authfail=>size=10;autoexpire=120',
      'wsconn=>size=8;autoexpire=60;updateexpire=0',
    ]) {
      expect(code.replace(/\s+/g, ''), `htable ${table}`).toContain(`modparam("htable","htable","${table}")`);
    }
    expect(code).toMatch(/^listen=tls:10\.0\.20\.10:7443\b/m);
    expect(code).toMatch(/^listen=udp:10\.0\.10\.10:5060\b/m);
    expect(code).toMatch(/^listen=udp:10\.0\.20\.10:5060\b/m);
    expect(code).toMatch(/modparam\(\s*"auth_ephemeral"\s*,\s*"username_format"\s*,\s*1\s*\)/);
  });

  it('`tls.cfg` is TLSv1.2+ with the dev cert; `dispatcher.list` pins fs1 to the voice socket', () => {
    const tlsCfg = readRepoFile('infra', 'kamailio', 'tls.cfg');
    expect(tlsCfg).toMatch(/^\s*method\s*=\s*TLSv1\.2\+\s*$/m);
    expect(tlsCfg).toMatch(/^\s*verify_certificate\s*=\s*no\s*$/m);
    expect(tlsCfg).toMatch(/^\s*require_certificate\s*=\s*no\s*$/m);
    expect(tlsCfg).toMatch(/^\s*certificate\s*=\s*\/etc\/kamailio\/certs\/dev\.crt\s*$/m);
    expect(tlsCfg).toMatch(/^\s*private_key\s*=\s*\/etc\/kamailio\/certs\/dev\.key\s*$/m);
    const ds = readRepoFile('infra', 'kamailio', 'dispatcher.list')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    expect(ds).toHaveLength(1);
    expect(ds[0]).toMatch(/^1\s+sip:10\.0\.10\.11:5060\s+0\s+0\s+\S*sock=udp:10\.0\.10\.10:5060\S*/);
    expect(ds[0]).toMatch(/name=fs1/);
  });

  it('the dialplan has no catch-all `hangup SERVICE_UNAVAILABLE`, and has 9196 and 9197', () => {
    const xml = readRepoFile('infra', 'freeswitch', 'conf', 'dialplan', 'default.xml');
    expect(xml).not.toMatch(/data="SERVICE_UNAVAILABLE"/);
    expect(xml).toMatch(/<context name="azidtalk_routing">/);
    for (const [ext, app] of [
      ['9196', /application="echo"/],
      ['9197', /tone_stream:\/\/%\(1000,0,1000\);loops=-1/],
      ['9195', /local_stream:\/\/moh/],
    ] as const) {
      const re = new RegExp(
        `<extension[^>]*>\\s*<condition[^>]*field="destination_number"[^>]*expression="\\^${ext}\\$"[\\s\\S]*?</extension>`,
      );
      const m = re.exec(xml);
      expect(m, `extension ${ext} missing`).not.toBeNull();
      expect(m![0], `${ext} action`).toMatch(app);
    }
    // Spec 21 §8: azid_context is the only place ${sip_h_X-AZ-Tenant} is read; tenant_extension bridges via ${azid_tenant_slug}.
    expect(xml).toMatch(/field="\$\{sip_h_X-AZ-Tenant\}"\s+expression="\^\(\[a-z0-9\]\{3,20\}\)\$"/);
    expect(xml).toMatch(/application="export"\s+data="azid_tenant_slug=\$1"\s+inline="true"/);
    expect(xml).toMatch(/sofia\/internal\/\$\{azid_tenant_slug\}-\$1@azidtalk\.local;fs_path=sip:10\.0\.10\.10:5060/);
    expect(xml).toMatch(/UNALLOCATED_NUMBER/);
    // Media-bearing and catch-all extensions set media_timeout and the codec string.
    const extensions = xml.match(/<extension[\s\S]*?<\/extension>/g) ?? [];
    expect(extensions.length).toBeGreaterThanOrEqual(5);
    for (const e of extensions) {
      const name = /name="([^"]+)"/.exec(e)?.[1];
      if (name === 'azid_context' || name === 'azid_caller' || name === 'azid_no_tenant') continue;
      expect(e, `${name}: media_timeout`).toMatch(/media_timeout=20000/);
      expect(e, `${name}: codec string`).toMatch(/absolute_codec_string=OPUS@48000h@20i,PCMU/);
    }
  });

  it('L2: `freeswitch.xml` ends by clearing `esl_password`', () => {
    const xml = readRepoFile('infra', 'freeswitch', 'conf', 'freeswitch.xml').trim();
    const idx = xml.lastIndexOf('<X-PRE-PROCESS cmd="set" data="esl_password="/>');
    expect(idx, 'clearing X-PRE-PROCESS missing').toBeGreaterThan(-1);
    // Nothing but closing tags/comments after it.
    expect(xml.slice(idx).replace(/<!--[\s\S]*?-->/g, '')).toMatch(
      /^<X-PRE-PROCESS cmd="set" data="esl_password="\/>\s*(<\/[a-z-]+>\s*)*$/,
    );
  });
});

describe('2 Packages', () => {
  it('the web package depends on `sip.js` exactly `0.21.2`; the API on `ioredis` exactly `6.1.0`', () => {
    const web = readRepoJson<{ dependencies?: Record<string, string> }>('apps', 'web', 'package.json');
    expect(web.dependencies?.['sip.js']).toBe('0.21.2');
    const api = readRepoJson<{ dependencies?: Record<string, string> }>('apps', 'api', 'package.json');
    expect(api.dependencies?.['ioredis']).toBe('6.1.0');
  });
});
