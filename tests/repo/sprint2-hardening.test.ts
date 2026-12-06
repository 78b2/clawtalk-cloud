// Sprint 2 hardening (F1 REGISTER identity, F2 known dialog, F4 ban counting, ADD_BUNDLE mid, TURN allow-list).
// Static checks of infra/kamailio/kamailio.cfg and infra/coturn/turnserver.conf. The live behaviour is covered by
// tests/smoke/{kamailio-wss,turn,toll-fraud}.smoke.test.ts.
import { existsSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fromRoot, readRepoFile } from '../helpers/repo.js';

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

/** Body of a block such as `route[AUTH] { ... }` (brace-matched), or '' when missing. */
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

const route = (name: string) => block(kamailioCode(), new RegExp(`(^|\\n)\\s*route\\s*\\[\\s*${name}\\s*\\]\\s*\\{`));

/** Non-comment `key=value` lines of turnserver.conf. */
function turnLines(): string[] {
  return readRepoFile('infra', 'coturn', 'turnserver.conf')
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*$/, '').trim())
    .filter(Boolean);
}

describe('2 Hardening: kamailio.cfg', () => {
  it('loads the `dialog` module', () => {
    const loaded = [...kamailioCode().matchAll(/loadmodule\s+"([a-z_]+)(\.so)?"/g)].map((m) => m[1]);
    expect(loaded).toContain('dialog');
  });

  it('the in-dialog route calls `is_known_dlg()` before relaying', () => {
    const body = route('WITHINDLG');
    expect(body, 'route[WITHINDLG] missing').not.toBe('');
    const known = body.search(/is_known_dlg\s*\(\s*\)/);
    expect(known, 'is_known_dlg() not called in route[WITHINDLG]').toBeGreaterThan(-1);
    // Every relay in the route (route(RELAY) / t_relay) other than the stateless-ACK t_check_trans branch comes after.
    const relays = [...body.matchAll(/route\s*\(\s*RELAY\s*\)/g)].map((m) => m.index!);
    expect(relays.length, 'route[WITHINDLG] never relays').toBeGreaterThan(0);
    for (const r of relays) expect(r, 'route(RELAY) before is_known_dlg()').toBeGreaterThan(known);
    // The unknown-dialog branch refuses rather than relays.
    const neg = /if\s*\(\s*!\s*is_known_dlg\s*\(\s*\)\s*\)\s*\{/.exec(body);
    expect(neg, 'expected `if (!is_known_dlg()) { ... }`').not.toBeNull();
    const branch = block(body.slice(neg!.index), /\{/);
    expect(branch).toMatch(/sl_send_reply\(\s*"(403|481)"/);
    expect(branch).toMatch(/exit\s*;/);
    expect(branch).not.toMatch(/t_relay|route\s*\(\s*RELAY\s*\)/);
  });

  it('the WS branch of the in-dialog route refuses (403) a next hop that is not FreeSWITCH (`$nh(d) != FS_IP`, port 5060) before relaying', () => {
    const body = route('WITHINDLG');
    expect(body, 'route[WITHINDLG] missing').not.toBe('');
    const ws = /if\s*\(\s*\$var\(is_ws\)\s*==\s*1\s*\)\s*\{/.exec(body);
    expect(ws, 'expected `if ($var(is_ws) == 1) { ... }` in route[WITHINDLG]').not.toBeNull();
    const wsBranch = block(body.slice(ws!.index), /\{/);
    const check = /if\s*\(([^{}]*\$nh\(d\)\s*!=\s*FS_IP[^{}]*)\)\s*\{/.exec(wsBranch);
    expect(check, 'no `if (... $nh(d) != FS_IP ...) {` in the WS branch').not.toBeNull();
    expect(check![1], 'the next-hop check must also pin the port').toMatch(/\$nh\(p\)\s*!=\s*"5060"/);
    // The condition is a real comparison, not short-circuited to a constant.
    expect(check![1]).not.toMatch(/^\s*0\s*(&&|$)|&&\s*0\s*\)?\s*$/);
    const refuse = block(wsBranch.slice(check!.index), /\{/);
    expect(refuse).toMatch(/sl_send_reply\(\s*"403"/);
    expect(refuse).toMatch(/exit\s*;/);
    expect(refuse).not.toMatch(/t_relay|route\s*\(\s*RELAY\s*\)/);
    // ...and it comes before every relay of the route.
    const at = ws!.index + check!.index;
    for (const m of body.matchAll(/route\s*\(\s*RELAY\s*\)/g))
      expect(m.index!, 'route(RELAY) before the next-hop check').toBeGreaterThan(at);
  });

  it('REGISTER authentication calls `autheph_check_to()` and refuses a From/To mismatch with 403', () => {
    const auth = route('AUTH');
    expect(auth, 'route[AUTH] missing').not.toBe('');
    expect(auth).toMatch(/autheph_check_to\s*\(\s*\)/);
    const reg = /if\s*\(\s*is_method\(\s*"REGISTER"\s*\)\s*\)\s*\{[^{}]*autheph_check_to/.exec(auth);
    expect(reg, 'autheph_check_to() is not inside a REGISTER-only branch').not.toBeNull();
    const branch = block(auth.slice(auth.indexOf('autheph_check_to') - 200), /if\s*\(\s*!\s*autheph_check_to/);
    expect(branch).toMatch(/sl_send_reply\(\s*"403"/);
    // autheph_check_to must run before save("location") can happen (it is in AUTH; save is in the REGISTER handler).
    expect(kamailioCode()).toMatch(/route\s*\(\s*AUTH\s*\)[\s\S]*save\(\s*"location"/);
  });

  it('`COUNT_FAIL` only runs from AUTH when an `Authorization` or `Proxy-Authorization` header is present', () => {
    const auth = route('AUTH');
    expect(auth).toMatch(/is_present_hf\(\s*"Authorization"\s*\)/);
    expect(auth).toMatch(/is_present_hf\(\s*"Proxy-Authorization"\s*\)/);
    // Every route(COUNT_FAIL) in AUTH sits inside an if whose condition mentions the credential header test
    // (directly, or via a flag variable set from it).
    const flag = /\$var\((\w+)\)\s*=\s*1\s*;/.exec(
      block(auth, /if\s*\(\s*is_present_hf\(\s*"Authorization"\s*\)\s*\|\|\s*is_present_hf\(\s*"Proxy-Authorization"\s*\)\s*\)/),
    )?.[1];
    const calls = [...auth.matchAll(/route\s*\(\s*COUNT_FAIL\s*\)/g)];
    expect(calls.length, 'AUTH never counts failures').toBeGreaterThan(0);
    for (const c of calls) {
      // Innermost enclosing `if (...) {` before the call.
      const before = auth.slice(0, c.index);
      const ifs = [...before.matchAll(/if\s*\(([^{]*)\)\s*\{/g)];
      const cond = ifs.at(-1)?.[1] ?? '';
      const guarded =
        /is_present_hf\(\s*"(Proxy-)?Authorization"\s*\)/.test(cond) ||
        (flag !== undefined && new RegExp(`\\$var\\(${flag}\\)\\s*==\\s*1`).test(cond));
      expect(guarded, `route(COUNT_FAIL) under \`if (${cond.trim()})\` is not gated on credentials`).toBe(true);
    }
  });

  it('`ADD_BUNDLE` checks `$var(mid)` against a strict regex before using it', () => {
    const body = route('ADD_BUNDLE');
    expect(body, 'route[ADD_BUNDLE] missing').not.toBe('');
    const check = /\$var\(mid\)\s*=~\s*"(\^[^"]+\$)"/.exec(body);
    expect(check, 'no `$var(mid) =~ "^...$"` check').not.toBeNull();
    const re = new RegExp(check![1]!);
    for (const ok of ['0', 'audio', 'a_b-1']) expect(re.test(ok), ok).toBe(true);
    for (const bad of ['', '0\r\na=x', '0 1', 'a/b', '\\1', 'x'.repeat(65)]) expect(re.test(bad), JSON.stringify(bad)).toBe(false);
    // The check is negated and returns before the body is rewritten.
    const use = body.search(/subst_body\(\s*"[^"]*\$var\(mid\)/);
    expect(use, '$var(mid) never used in subst_body').toBeGreaterThan(-1);
    expect(check!.index).toBeLessThan(use);
    expect(body.slice(check!.index, use)).toMatch(/return\s*;/);
    expect(body.slice(0, check!.index)).toMatch(/!\s*\(\s*$/);
  });
});

describe('2 Hardening: turnserver.conf', () => {
  it('denies `0.0.0.0-255.255.255.255` and the full IPv6 range', () => {
    const denied = turnLines()
      .filter((l) => /^denied-peer-ip\s*=/.test(l))
      .map((l) => l.replace(/^denied-peer-ip\s*=\s*/, '').toLowerCase());
    expect(denied).toContain('0.0.0.0-255.255.255.255');
    expect(denied.some((d) => /^(::|0:0:0:0:0:0:0:0)-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff$/.test(d))).toBe(true);
  });

  it('`allowed-peer-ip=10.0.20.20` is the only allow', () => {
    const allowed = turnLines().filter((l) => /^allowed-peer-ip\b/.test(l));
    expect(allowed.map((l) => l.replace(/\s+/g, ''))).toEqual(['allowed-peer-ip=10.0.20.20']);
  });

  it('has `no-tcp-relay`, `user-quota` and `total-quota`', () => {
    const lines = turnLines();
    expect(lines).toContain('no-tcp-relay');
    expect(
      lines.some((l) => /^user-quota\s*=\s*[1-9]\d*$/.test(l)),
      'user-quota=N',
    ).toBe(true);
    expect(
      lines.some((l) => /^total-quota\s*=\s*[1-9]\d*$/.test(l)),
      'total-quota=N',
    ).toBe(true);
  });
});
