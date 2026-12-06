// Spec 19 §8 1.2 FreeSWITCH (S) & Spec 21 §11.3 (L-j ESL ACL + dialplan context variables)
import net from 'node:net';
import { beforeAll, expect, it, vi } from 'vitest';
import { describeWithDocker, ensureStackUp, eslDenied, eslProbe, execSh, publishedPorts, rootEnv } from '../helpers/docker.js';
import { GATEWAY_IPS, PROBE_IPS, SERVICE_IPS } from '../helpers/probe-ips.js';
import { ephemeral, kamailioSecret, probe, probeInteractive, stackMode, waitNoFsChannels, wssTarget } from '../helpers/stack.js';

const FS_VOICE_IP = SERVICE_IPS.freeswitchVoice;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseChannelRows(showChannelsOut: string): Array<{ uuid: string; line: string }> {
  return showChannelsOut
    .split(/\r?\n/)
    .map((line) => ({ uuid: line.split(',')[0]?.trim() ?? '', line }))
    .filter((row) => UUID_RE.test(row.uuid));
}

function dumpVar(dumpText: string, varName: string): string | undefined {
  const m = new RegExp(`^variable_${varName}:\\s*(.*)$`, 'm').exec(dumpText);
  return m?.[1]?.trim();
}

/** Polls `show channels` until exactly `n` channel rows are listed (FS flushes them to SQLite asynchronously). */
async function waitChannelRows(n: number, timeoutMs = 5_000): Promise<Array<{ uuid: string; line: string }>> {
  let rows: Array<{ uuid: string; line: string }> = [];
  await vi.waitFor(
    async () => {
      rows = parseChannelRows(await fsApi('show channels'));
      expect(rows.length, `expected ${n} channel(s), got:\n${rows.map((x) => x.line).join('\n')}`).toBe(n);
    },
    { timeout: timeoutMs, interval: 200 },
  );
  return rows;
}

/**
 * After a dialplan call: wait for the probe's BYE to clear the channels. If the test already failed (the probe may
 * have been killed before its BYE), hang up whatever is left so the next test starts clean, and never let this cleanup
 * replace the original error.
 */
async function cleanupChannels(failed: boolean): Promise<void> {
  if (!failed) return waitNoFsChannels(10_000);
  await fsApi('hupall NORMAL_CLEARING').catch(() => undefined);
  await waitNoFsChannels(10_000).catch(() => undefined);
}
/** Runs an fs_cli API command inside the container, authenticating with the container's own ESL password. */
async function fsApi(command: string): Promise<string> {
  const res = await execSh('freeswitch', `fs_cli -p "$FS_ESL_PASSWORD" -x "${command}"`);
  if (res.code !== 0) throw new Error(`fs_cli -x "${command}" failed (${res.code}): ${res.stderr}`);
  return res.stdout;
}

/** Authenticates to ESL from the host (127.0.0.1:8021) and returns the Reply-Text. */
function eslAuth(password: string, timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port: 8021 });
    let buf = '';
    let sent = false;
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`ESL: no auth reply; got ${JSON.stringify(buf)}`));
    }, timeoutMs);
    const finish = (value: string) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(value);
    };
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      if (!sent && buf.includes('auth/request')) {
        sent = true;
        buf = '';
        sock.write(`auth ${password}\n\n`);
        return;
      }
      const m = /Reply-Text:\s*([^\n]+)/.exec(buf);
      if (sent && m) finish(m[1]!.trim());
    });
    sock.on('close', () => finish(buf.trim() === '' ? '<closed>' : buf.trim()));
    sock.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

await describeWithDocker('1.2 Smoke: FreeSWITCH', () => {
  beforeAll(async () => {
    const up = await ensureStackUp();
    if (up.code !== 0) throw new Error(`stack did not come up: ${up.stderr}`);
  });

  it('status is UP', async () => {
    expect(await fsApi('status')).toMatch(/\bUP\b/);
  });

  it('`mod_opus`, `mod_sofia` and `mod_event_socket` are loaded', async () => {
    for (const mod of ['mod_opus', 'mod_sofia', 'mod_event_socket']) {
      expect((await fsApi(`module_exists ${mod}`)).trim(), mod).toBe('true');
    }
  });

  it('`mod_verto` and `mod_signalwire` are not loaded', async () => {
    for (const mod of ['mod_verto', 'mod_signalwire']) {
      expect((await fsApi(`module_exists ${mod}`)).trim(), mod).toBe('false');
    }
  });

  it('`global_codec_prefs` starts with `OPUS`', async () => {
    expect((await fsApi('global_getvar global_codec_prefs')).trim()).toMatch(/^OPUS\b/);
  });

  it('ESL rejects `ClueCon`', async () => {
    // Loopback inside the container works in every compose mode (127.0.0.0/8 is in esl_allowed).
    const bad = await eslProbe('freeswitch', '127.0.0.1', 8021, 'ClueCon');
    expect(bad.banner, bad.raw).toMatch(/auth\/request/);
    expect(bad.reply, bad.raw).toMatch(/-ERR/);
    expect(bad.reply).not.toMatch(/\+OK/);
    // Control: the container's own password is accepted.
    const good = await eslProbe('freeswitch', '127.0.0.1', 8021, '-');
    expect(good.reply, good.raw).toMatch(/Reply-Text:\s*\+OK/);
    // Dev mode only: the loopback host publish (gateway 10.0.10.1 is in the ACL).
    if ('8021/tcp' in (await publishedPorts('freeswitch'))) {
      const reply = await eslAuth('ClueCon');
      expect(reply).toMatch(/-ERR/);
      expect(reply).not.toMatch(/\+OK/);
      expect(await eslAuth(rootEnv().get('FS_ESL_PASSWORD')!)).toMatch(/^\+OK/);
    } else {
      console.warn('[smoke] ESL host check skipped: 8021 is not published (base compose).');
    }
  });

  it('M3: ESL from kamailio (and rtpengine) on the voice network is denied by the ACL', async () => {
    // esl_allowed = 10.0.10.1/32, 127.0.0.0/8, ::1. mod_event_socket accepts TCP, then sends
    // `Content-Type: text/rude-rejection` ("Access Denied, go away.") and closes — never auth/request.
    for (const svc of ['kamailio', 'rtpengine']) {
      const p = await eslProbe(svc, FS_VOICE_IP, 8021, '');
      expect(p.banner, `${svc}: got an ESL auth prompt — ACL lets it in:\n${p.raw}`).not.toMatch(/auth\/request/);
      expect(eslDenied(p), `${svc}: ESL not denied:\n${p.raw}`).toBe(true);
      if (p.connected) expect(`${p.banner}\n${p.rest}`, p.raw).toMatch(/rude-rejection|Access Denied/i);
    }
  });

  it('`list_users` is empty', async () => {
    const rows = (await fsApi('list_users'))
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('userid|') && !/^\+OK/.test(l));
    expect(rows).toEqual([]);
  });

  it('L-j: ESL from eslVoice on the voice network is refused; gateway IP is allowed only in dev mode', async () => {
    const p = await probe<{ connected: boolean; raw: string; closed?: boolean; error?: string; timeout?: boolean }>(PROBE_IPS.eslVoice, {
      cmd: 'esl-connect',
      host: FS_VOICE_IP,
      port: 8021,
    });
    expect(p.raw).not.toMatch(/auth\/request/);
    expect(p.connected ? /rude-rejection|Access Denied/i.test(p.raw) || Boolean(p.closed || p.error) : true).toBe(true);

    const mode = await stackMode();
    const aclRes = (await fsApi(`acl ${GATEWAY_IPS.voice} esl_allowed`)).trim();
    expect(aclRes).toBe(mode === 'dev' ? 'true' : 'false');
  });

  it('Dialplan (devtest-1001 -> 9196): uuid_dump exposes azid_tenant_slug, azid_call_id, azid_sip_user', async () => {
    await waitNoFsChannels(10_000);
    const cred = ephemeral('devtest-1001', kamailioSecret());
    let dumpText = '';
    let failed = false;
    try {
      const r = await probeInteractive<{ invite: Array<number | null> }>(
        PROBE_IPS.fsDialplanEdge,
        { cmd: 'dial-and-hold', ...wssTarget(), ...cred, target: '9196' },
        async () => {
          // FreeSWITCH writes `channels` to its SQLite core DB asynchronously (~100-500 ms after 200 OK): poll.
          const rows = await waitChannelRows(1);
          dumpText = await fsApi(`uuid_dump ${rows[0]!.uuid}`);
        },
      );
      expect(r.invite).toEqual([401, 200]);
      expect(dumpVar(dumpText, 'azid_tenant_slug')).toBe('devtest');
      expect(dumpVar(dumpText, 'azid_call_id')).toMatch(UUID_RE);
      expect(dumpVar(dumpText, 'azid_sip_user')).toBe('devtest-1001');
    } catch (e) {
      failed = true;
      throw e;
    } finally {
      await cleanupChannels(failed);
    }
  }, 90_000);

  it('Dialplan (bridged devtest-1001 -> 1002): B-leg exposes exported slug & A-leg call id, plus azid_sip_user=devtest-1002', async () => {
    await waitNoFsChannels(10_000);
    const secret = kamailioSecret();
    const caller = ephemeral('devtest-1001', secret);
    const callee = ephemeral('devtest-1002', secret);
    let aDump = '';
    let bDump = '';
    let aUuid = '';
    let failed = false;
    try {
      const r = await probeInteractive<{ invite: Array<number | null> }>(
        PROBE_IPS.fsDialplanEdge,
        { cmd: 'dial-and-hold', ...wssTarget(), ...caller, listener: callee, target: '1002' },
        async () => {
          const rows = await waitChannelRows(2);
          const aRow = rows.find((x) => x.line.includes('devtest-1001')) ?? rows[0]!;
          const bRow = rows.find((x) => x.uuid !== aRow.uuid)!;
          aUuid = aRow.uuid;
          aDump = await fsApi(`uuid_dump ${aRow.uuid}`);
          bDump = await fsApi(`uuid_dump ${bRow.uuid}`);
        },
      );
      expect(r.invite).toEqual([401, 200]);
      const aCallId = dumpVar(aDump, 'azid_call_id');
      expect(aCallId).toBe(aUuid);
      expect(dumpVar(bDump, 'azid_tenant_slug')).toBe('devtest');
      expect(dumpVar(bDump, 'azid_call_id')).toBe(aCallId);
      expect(dumpVar(bDump, 'azid_sip_user')).toBe('devtest-1002');
    } catch (e) {
      failed = true;
      throw e;
    } finally {
      await cleanupChannels(failed);
    }
  }, 90_000);
});
