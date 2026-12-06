#!/usr/bin/env node
// Sprint 2 smoke probe (spec 20 §10.3). Node built-ins ONLY: it runs inside a throwaway
// `node:26.13.1-trixie-slim` container on a compose network (fixed IP), and is also imported on the host for the
// dev-only checks that go through the 127.0.0.1 publishes.
//
// CLI: `node sip-probe.mjs` with the request in the PROBE_JSON environment variable (never argv, so no credential
// ever lands in a process list). Prints exactly one line `PROBE_RESULT <json>` on stdout.
//
// Test infrastructure only.
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

const rand = (n = 8) => crypto.randomBytes(n).toString('hex');
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** First non-internal IPv4 address of this host/container. */
export function localIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return '127.0.0.1';
}

// ---------------------------------------------------------------------------------------------------------------
// TLS protocol versions
// ---------------------------------------------------------------------------------------------------------------

/**
 * One TLS handshake pinned to `version`. `tcpConnected` tells a server-side refusal (TCP up, handshake failed) from
 * a closed port. Legacy versions use SECLEVEL=0 so the CLIENT never refuses them by itself.
 */
export function tlsHandshake({ host, port, version, servername = 'localhost', timeoutMs = 5000 }) {
  return new Promise((resolve) => {
    let tcpConnected = false;
    let done = false;
    const legacy = version === 'TLSv1' || version === 'TLSv1.1';
    const sock = tls.connect({
      host,
      port,
      servername,
      minVersion: version,
      maxVersion: version,
      rejectUnauthorized: false,
      ...(legacy ? { ciphers: 'DEFAULT:@SECLEVEL=0' } : {}),
    });
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve({ version, tcpConnected, ...r });
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs);
    sock.on('connect', () => (tcpConnected = true));
    sock.on('secureConnect', () => finish({ ok: true, protocol: sock.getProtocol() }));
    sock.on('error', (e) => finish({ ok: false, error: `${e.code ?? ''} ${e.message}`.trim() }));
    sock.on('close', () => finish({ ok: false, error: 'closed' }));
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Minimal WebSocket client (RFC 6455), text frames only, client-masked.
// ---------------------------------------------------------------------------------------------------------------

function encodeFrame(text, opcode = 0x1) {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

/**
 * Opens a (W)SS connection and performs the upgrade. Resolves with the HTTP status; when it is 101, `ws` can send
 * text and emits each received text message to `onMessage`.
 * `origin: null` sends no Origin header at all.
 */
export function wsOpen({ host, port, origin, useTls = true, servername = 'localhost', protocol = 'sip', timeoutMs = 5000 }) {
  return new Promise((resolve) => {
    let tcpConnected = false;
    let done = false;
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const listeners = [];
    const sock = useTls ? tls.connect({ host, port, servername, rejectUnauthorized: false }) : net.connect({ host, port });
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ tcpConnected, ...r });
    };
    const timer = setTimeout(() => {
      finish({ status: null, error: 'timeout', raw: buf.toString('latin1') });
      sock.destroy();
    }, timeoutMs);
    const onConnected = () => {
      tcpConnected = true;
      const key = crypto.randomBytes(16).toString('base64');
      const lines = [
        'GET / HTTP/1.1',
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Protocol: ${protocol}`,
      ];
      if (origin !== null && origin !== undefined) lines.push(`Origin: ${origin}`);
      sock.write(`${lines.join('\r\n')}\r\n\r\n`);
    };
    sock.on(useTls ? 'secureConnect' : 'connect', onConnected);
    if (useTls) sock.on('connect', () => (tcpConnected = true));
    const ws = {
      send: (text) => sock.write(encodeFrame(text)),
      onMessage: (fn) => listeners.push(fn),
      close: () => {
        try {
          sock.write(encodeFrame('', 0x8));
        } catch {
          /* ignore */
        }
        sock.destroy();
      },
      get closed() {
        return sock.destroyed;
      },
    };
    const parseFrames = () => {
      for (;;) {
        if (buf.length < 2) return;
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const masked = (buf[1] & 0x80) !== 0;
        const maskKey = masked ? buf.subarray(off, off + 4) : null;
        if (masked) off += 4;
        if (buf.length < off + len) return;
        let payload = buf.subarray(off, off + len);
        if (maskKey) payload = Buffer.from(payload.map((b, i) => b ^ maskKey[i % 4]));
        buf = buf.subarray(off + len);
        if (opcode === 0x9) sock.write(encodeFrame(payload.toString('utf8'), 0xa));
        else if (opcode === 0x8) sock.destroy();
        else if (opcode === 0x1 || opcode === 0x0) for (const fn of listeners) fn(payload.toString('utf8'));
      }
    };
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (upgraded) return parseFrames();
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      const head = buf.subarray(0, end).toString('latin1');
      buf = buf.subarray(end + 4);
      const [statusLine, ...hdrLines] = head.split('\r\n');
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(statusLine)?.[1] ?? 0) || null;
      const headers = {};
      for (const l of hdrLines) {
        const i = l.indexOf(':');
        if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
      }
      if (status === 101) {
        upgraded = true;
        finish({ status, statusLine, headers, ws });
        parseFrames();
      } else {
        finish({ status, statusLine, headers, raw: head });
        sock.destroy();
      }
    });
    sock.on('error', (e) => finish({ status: null, error: `${e.code ?? ''} ${e.message}`.trim(), raw: buf.toString('latin1') }));
    sock.on('close', () => finish({ status: null, error: 'closed', raw: buf.toString('latin1') }));
  });
}

// ---------------------------------------------------------------------------------------------------------------
// SIP
// ---------------------------------------------------------------------------------------------------------------

export function parseSip(text) {
  const [head, ...rest] = text.split('\r\n\r\n');
  const lines = head.split('\r\n');
  const start = lines[0] ?? '';
  const headers = [];
  for (const l of lines.slice(1)) {
    const i = l.indexOf(':');
    if (i > 0) headers.push([l.slice(0, i).trim(), l.slice(i + 1).trim()]);
  }
  const m = /^SIP\/2\.0 (\d{3}) ?(.*)$/.exec(start);
  const get = (name) => headers.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
  const all = (name) => headers.filter(([k]) => k.toLowerCase() === name.toLowerCase()).map(([, v]) => v);
  return {
    isResponse: !!m,
    status: m ? Number(m[1]) : null,
    reason: m ? m[2] : null,
    method: m ? null : start.split(' ')[0],
    ruri: m ? null : start.split(' ')[1],
    start,
    headers,
    get,
    all,
    body: rest.join('\r\n\r\n'),
    raw: text,
  };
}

function parseChallenge(value) {
  const out = {};
  for (const m of value.replace(/^Digest\s+/i, '').matchAll(/(\w+)=("([^"]*)"|[^,\s]+)/g)) out[m[1].toLowerCase()] = m[3] ?? m[2];
  return out;
}

/** RFC 2617 digest (qop=auth when offered). */
export function digestHeader({ challenge, method, uri, username, password, nc = 1 }) {
  const c = parseChallenge(challenge);
  const ha1 = md5(`${username}:${c.realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const qop = c.qop ? c.qop.split(',')[0].trim() : undefined;
  const ncHex = nc.toString(16).padStart(8, '0');
  const cnonce = rand(6);
  const response = qop ? md5(`${ha1}:${c.nonce}:${ncHex}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${c.nonce}:${ha2}`);
  const parts = [
    `username="${username}"`,
    `realm="${c.realm}"`,
    `nonce="${c.nonce}"`,
    `uri="${uri}"`,
    `response="${response}"`,
    'algorithm=MD5',
  ];
  if (qop) parts.push(`qop=${qop}`, `nc=${ncHex}`, `cnonce="${cnonce}"`);
  if (c.opaque) parts.push(`opaque="${c.opaque}"`);
  return `Digest ${parts.join(', ')}`;
}

const FAKE_FINGERPRINT = Array.from({ length: 32 }, (_, i) => (i * 7 + 16).toString(16).padStart(2, '0').toUpperCase()).join(':');

/** A WebRTC-shaped offer (DTLS-SRTP, ICE, Opus) that rtpengine accepts. Media never flows in these probes. */
export function webrtcSdp(ip) {
  return [
    'v=0',
    `o=- ${Date.now()} 1 IN IP4 ${ip}`,
    's=-',
    `c=IN IP4 ${ip}`,
    't=0 0',
    'm=audio 40000 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2',
    `a=fingerprint:sha-256 ${FAKE_FINGERPRINT}`,
    'a=setup:actpass',
    'a=ice-ufrag:azid',
    'a=ice-pwd:azidsmokeprobeicepassword0',
    `a=candidate:1 1 udp 2122260223 ${ip} 40000 typ host`,
    'a=rtcp-mux',
    'a=mid:0',
    'a=sendrecv',
    '',
  ].join('\r\n');
}

/**
 * A SIP UA over one WebSocket. Tracks client transactions by Via branch; answers incoming OPTIONS with 200 and,
 * by default, incoming INVITEs with 486 (recording them).
 */
export class WsUa {
  constructor(ws, { domain, user, viaHost = `${rand(4)}.invalid`, userAgent = 'azid-smoke-probe' }) {
    this.ws = ws;
    this.domain = domain;
    this.user = user;
    this.viaHost = viaHost;
    this.userAgent = userAgent;
    this.cseq = 1;
    this.pending = new Map();
    this.incoming = [];
    this.contactUser = rand(4);
    ws.onMessage((text) => this.onMessage(text));
  }

  get contact() {
    return `<sip:${this.contactUser}@${this.viaHost};transport=ws>`;
  }

  onMessage(text) {
    const msg = parseSip(text);
    if (msg.isResponse) {
      const branch = /branch=([^;,\s]+)/.exec(msg.get('Via') ?? '')?.[1];
      const p = branch && this.pending.get(branch);
      if (!p) return;
      p.all.push(msg);
      if (msg.status >= 200) {
        this.pending.delete(branch);
        p.resolve(msg);
      }
      return;
    }
    this.incoming.push(msg);
    if (msg.method === 'OPTIONS') this.reply(msg, 200, 'OK');
    else if (msg.method === 'INVITE' && this.onInvite) this.onInvite(msg);
    else if (msg.method === 'INVITE') this.reply(msg, 486, 'Busy Here');
    else if (msg.method === 'BYE' || msg.method === 'CANCEL') this.reply(msg, 200, 'OK');
  }

  reply(req, status, reason) {
    const lines = [`SIP/2.0 ${status} ${reason}`];
    for (const v of req.all('Via')) lines.push(`Via: ${v}`);
    lines.push(`From: ${req.get('From')}`);
    const to = req.get('To') ?? '';
    lines.push(`To: ${/;tag=/.test(to) ? to : `${to};tag=${rand(4)}`}`);
    lines.push(`Call-ID: ${req.get('Call-ID')}`, `CSeq: ${req.get('CSeq')}`, 'Content-Length: 0', '', '');
    this.ws.send(lines.join('\r\n'));
  }

  /** Sends a request; resolves with { final, all } (final null on timeout). */
  send({
    method,
    ruri,
    from,
    to,
    callId = rand(10),
    cseq = this.cseq++,
    headers = [],
    body = '',
    branch = `z9hG4bK${rand(8)}`,
    fromTag = rand(4),
    timeoutMs = 4000,
    expectReply = true,
  }) {
    const lines = [
      `${method} ${ruri} SIP/2.0`,
      `Via: SIP/2.0/WSS ${this.viaHost};branch=${branch}`,
      'Max-Forwards: 70',
      `From: <sip:${from ?? this.user}@${this.domain}>;tag=${fromTag}`,
      `To: ${to ?? `<${ruri}>`}`,
      `Call-ID: ${callId}`,
      `CSeq: ${cseq} ${method}`,
      `User-Agent: ${this.userAgent}`,
      ...headers,
    ];
    if (body) lines.push('Content-Type: application/sdp');
    lines.push(`Content-Length: ${Buffer.byteLength(body)}`, '', body);
    const p = { all: [] };
    const promise = new Promise((resolve) => (p.resolve = resolve));
    if (expectReply) this.pending.set(branch, p);
    this.ws.send(lines.join('\r\n'));
    if (!expectReply) return Promise.resolve({ final: null, all: [], branch, callId, cseq, fromTag });
    const timer = setTimeout(() => {
      this.pending.delete(branch);
      p.resolve(null);
    }, timeoutMs);
    return promise.then((final) => {
      clearTimeout(timer);
      return { final, all: p.all, branch, callId, cseq, fromTag };
    });
  }

  /** ACK for a non-2xx final response to an INVITE (same branch, same CSeq number). */
  ackNon2xx(tx, ruri, final) {
    const lines = [
      `ACK ${ruri} SIP/2.0`,
      `Via: SIP/2.0/WSS ${this.viaHost};branch=${tx.branch}`,
      'Max-Forwards: 70',
      `From: <sip:${this.user}@${this.domain}>;tag=${tx.fromTag}`,
      `To: ${final.get('To')}`,
      `Call-ID: ${tx.callId}`,
      `CSeq: ${tx.cseq} ACK`,
      'Content-Length: 0',
      '',
      '',
    ];
    this.ws.send(lines.join('\r\n'));
  }

  /**
   * REGISTER; answers one digest challenge with (authUser, password) when given. Returns every final status in
   * order, e.g. [401, 200]; `null` marks a request that got no answer within the timeout (dropped).
   */
  //
  // `extraCredentials` (H1 negative tests): more credential headers on the authorized REGISTER, each a digest answer
  // to the same challenge: `[{ header: 'Authorization' | 'Proxy-Authorization', username, password, before? }]`, or a
  // literal header line `[{ line: 'Authorization: Digest ...', before? }]` (e.g. a foreign realm).
  // `before: true` puts it ahead of the real Authorization (so it is the FIRST Authorization header).
  async register({ authUser, password, expires = 60, timeoutMs = 4000, wrongPasswordRetries = 0, toUser, extraCredentials = [] }) {
    const ruri = `sip:${this.domain}`;
    // `toUser` overrides the To (AoR) user only; From stays `this.user`.
    const aor = `<sip:${toUser ?? this.user}@${this.domain}>`;
    const callId = rand(10);
    const fromTag = rand(4);
    const base = { method: 'REGISTER', ruri, to: aor, callId, fromTag, timeoutMs };
    const headers = [`Contact: ${this.contact};expires=${expires}`, `Expires: ${expires}`];
    const statuses = [];
    const first = await this.send({ ...base, headers });
    statuses.push(first.final?.status ?? null);
    const challenge = first.final?.get('WWW-Authenticate');
    if (!first.final || first.final.status !== 401 || !challenge || !authUser) return { statuses, last: first.final };
    let last = first.final;
    let nc = 1;
    for (let i = 0; i < wrongPasswordRetries; i++) {
      const auth = digestHeader({ challenge, method: 'REGISTER', uri: ruri, username: authUser, password: `wrong-${rand(6)}`, nc: nc++ });
      const r = await this.send({ ...base, headers: [...headers, `Authorization: ${auth}`] });
      statuses.push(r.final?.status ?? null);
      last = r.final;
    }
    if (password !== undefined) {
      const auth = digestHeader({ challenge, method: 'REGISTER', uri: ruri, username: authUser, password, nc: nc++ });
      const extra = (before) =>
        extraCredentials
          .filter((c) => Boolean(c.before) === before)
          .map((c) =>
            c.line
              ? c.line
              : `${c.header}: ${digestHeader({ challenge, method: 'REGISTER', uri: ruri, username: c.username, password: c.password, nc })}`,
          );
      const r = await this.send({ ...base, headers: [...headers, ...extra(true), `Authorization: ${auth}`, ...extra(false)] });
      statuses.push(r.final?.status ?? null);
      last = r.final;
    }
    return { statuses, last };
  }

  /**
   * INVITE (with one digest round when credentials are given). ACKs every non-2xx final.
   * `authHeadersBefore` / `authHeadersAfter` (H1): literal header lines added ONLY to the authorized retry, before
   * or after the real credential header.
   */
  // `repeatAuth` (H1): send the real credential header twice.
  async invite({
    target,
    authUser,
    password,
    extraHeaders = [],
    authHeadersBefore = [],
    authHeadersAfter = [],
    repeatAuth = false,
    timeoutMs = 8000,
  }) {
    const ruri = `sip:${target}@${this.domain}`;
    const callId = rand(10);
    const fromTag = rand(4);
    const sdp = webrtcSdp(localIp());
    const headers = [`Contact: ${this.contact}`, ...extraHeaders];
    const statuses = [];
    let tx = await this.send({ method: 'INVITE', ruri, callId, fromTag, headers, body: sdp, timeoutMs });
    statuses.push(tx.final?.status ?? null);
    if (tx.final && tx.final.status >= 300) this.ackNon2xx(tx, ruri, tx.final);
    const challenge = tx.final?.get('WWW-Authenticate') ?? tx.final?.get('Proxy-Authenticate');
    if (tx.final && (tx.final.status === 401 || tx.final.status === 407) && challenge && authUser) {
      const hdr = tx.final.status === 401 ? 'Authorization' : 'Proxy-Authorization';
      const auth = digestHeader({ challenge, method: 'INVITE', uri: ruri, username: authUser, password });
      tx = await this.send({
        method: 'INVITE',
        ruri,
        callId,
        fromTag,
        headers: [...headers, ...authHeadersBefore, `${hdr}: ${auth}`, ...(repeatAuth ? [`${hdr}: ${auth}`] : []), ...authHeadersAfter],
        body: sdp,
        timeoutMs,
      });
      statuses.push(tx.final?.status ?? null);
      if (tx.final && tx.final.status >= 300) this.ackNon2xx(tx, ruri, tx.final);
    }
    if (tx.final?.status === 200) {
      const ok = tx.final;
      const routeSet = ok
        .all('Record-Route')
        .flatMap((v) => v.split(/,(?=\s*<)/).map((s) => s.trim()))
        .reverse();
      const contact = /<([^>]+)>/.exec(ok.get('Contact') ?? '')?.[1] ?? '';
      const to = ok.get('To');
      const routeHeaders = routeSet.length ? [`Route: ${routeSet.join(', ')}`] : [];
      const ackCseq = Number(/^(\d+)/.exec(ok.get('CSeq') ?? '')?.[1] ?? 1);
      if (contact) {
        await this.send({
          method: 'ACK',
          ruri: contact,
          callId,
          fromTag,
          to,
          cseq: ackCseq,
          headers: [...routeHeaders, `Contact: ${this.contact}`],
          expectReply: false,
        });
        await this.send({
          method: 'BYE',
          ruri: contact,
          callId,
          fromTag,
          to,
          cseq: ackCseq + 1,
          headers: [...routeHeaders, `Contact: ${this.contact}`],
          timeoutMs,
        });
      }
    }
    return { statuses, provisional: tx.all.filter((m) => m.status < 200).map((m) => m.status) };
  }
}

/** Opens WSS and wraps it in a UA. Throws when the upgrade does not return 101. */
export async function openUa({ host, port, origin, domain, user, servername }) {
  const res = await wsOpen({ host, port, origin, servername });
  if (res.status !== 101) throw new Error(`WS upgrade to ${host}:${port} returned ${res.status ?? res.error}`);
  return new WsUa(res.ws, { domain, user });
}

/** Sends one SIP request over UDP; resolves with the first final status (or null on timeout). */
export function udpSip({ host, port, method = 'INVITE', ruri, fromUser = 'scanner', domain, extraHeaders = [], timeoutMs = 4000 }) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const responses = [];
    const timer = setTimeout(() => {
      sock.close();
      resolve({ final: null, responses });
    }, timeoutMs);
    sock.on('message', (buf) => {
      const msg = parseSip(buf.toString('utf8'));
      if (!msg.isResponse) return;
      responses.push(msg.status);
      if (msg.status >= 200) {
        clearTimeout(timer);
        // ACK the non-2xx final so the server stops retransmitting.
        if (method === 'INVITE') {
          const ack = [
            `ACK ${ruri} SIP/2.0`,
            `Via: ${msg.get('Via')}`,
            'Max-Forwards: 70',
            `From: ${msg.get('From')}`,
            `To: ${msg.get('To')}`,
            `Call-ID: ${msg.get('Call-ID')}`,
            `CSeq: ${(msg.get('CSeq') ?? '1').split(' ')[0]} ACK`,
            'Content-Length: 0',
            '',
            '',
          ].join('\r\n');
          sock.send(ack, port, host, () => {
            sock.close();
            resolve({ final: msg.status, reason: msg.reason, responses });
          });
        } else {
          sock.close();
          resolve({ final: msg.status, reason: msg.reason, responses });
        }
      }
    });
    sock.bind(0, () => {
      const ip = localIp();
      const lport = sock.address().port;
      const body = method === 'INVITE' ? webrtcSdp(ip).replace('UDP/TLS/RTP/SAVPF', 'RTP/AVP') : '';
      const lines = [
        `${method} ${ruri} SIP/2.0`,
        `Via: SIP/2.0/UDP ${ip}:${lport};rport;branch=z9hG4bK${rand(8)}`,
        'Max-Forwards: 70',
        `From: <sip:${fromUser}@${domain}>;tag=${rand(4)}`,
        `To: <${ruri}>`,
        `Call-ID: ${rand(10)}`,
        `CSeq: 1 ${method}`,
        `Contact: <sip:${fromUser}@${ip}:${lport}>`,
        'User-Agent: azid-smoke-probe',
        ...extraHeaders,
      ];
      if (body) lines.push('Content-Type: application/sdp');
      lines.push(`Content-Length: ${Buffer.byteLength(body)}`, '', body);
      sock.send(lines.join('\r\n'), port, host);
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// TURN (RFC 5766 / 8656): Allocate + CreatePermission with long-term credentials
// ---------------------------------------------------------------------------------------------------------------

const MAGIC = 0x2112a442;
const ATTR = { USERNAME: 0x0006, MI: 0x0008, ERROR: 0x0009, REALM: 0x0014, NONCE: 0x0015, XOR_PEER: 0x0012, REQ_TRANSPORT: 0x0019 };

function stunAttr(type, value) {
  const pad = (4 - (value.length % 4)) % 4;
  const b = Buffer.alloc(4 + value.length + pad);
  b.writeUInt16BE(type, 0);
  b.writeUInt16BE(value.length, 2);
  value.copy(b, 4);
  return b;
}

function stunMessage(type, attrs, integrityKey) {
  const tid = crypto.randomBytes(12);
  let body = Buffer.concat(attrs);
  const header = Buffer.alloc(20);
  header.writeUInt16BE(type, 0);
  header.writeUInt32BE(MAGIC, 4);
  tid.copy(header, 8);
  if (integrityKey) {
    header.writeUInt16BE(body.length + 24, 2);
    const mac = crypto
      .createHmac('sha1', integrityKey)
      .update(Buffer.concat([header, body]))
      .digest();
    body = Buffer.concat([body, stunAttr(ATTR.MI, mac)]);
  }
  header.writeUInt16BE(body.length, 2);
  return Buffer.concat([header, body]);
}

function parseStun(buf) {
  const type = buf.readUInt16BE(0);
  const len = buf.readUInt16BE(2);
  const attrs = {};
  let off = 20;
  while (off + 4 <= 20 + len) {
    const t = buf.readUInt16BE(off);
    const l = buf.readUInt16BE(off + 2);
    attrs[t] = buf.subarray(off + 4, off + 4 + l);
    off += 4 + l + ((4 - (l % 4)) % 4);
  }
  let error = null;
  if (attrs[ATTR.ERROR]) {
    const e = attrs[ATTR.ERROR];
    error = (e[2] & 0x7) * 100 + e[3];
  }
  return { type, cls: ((type & 0x0100) >> 7) | ((type & 0x0010) >> 4), error, attrs };
}

function xorPeer(ip) {
  const v = Buffer.alloc(8);
  v[1] = 0x01;
  v.writeUInt16BE(0x1234 ^ (MAGIC >>> 16), 2);
  const parts = ip.split('.').map(Number);
  const addr = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  v.writeUInt32BE((addr ^ MAGIC) >>> 0, 4);
  return v;
}

/** A request/response channel for one TURN transport. */
function turnChannel({ transport, host, port, servername = 'localhost', timeoutMs = 4000 }) {
  return new Promise((resolve, reject) => {
    if (transport === 'udp') {
      const sock = dgram.createSocket('udp4');
      let waiter = null;
      sock.on('message', (m) => waiter?.(m));
      sock.bind(0, () =>
        resolve({
          request: (msg) =>
            new Promise((res) => {
              const t = setTimeout(() => res(null), timeoutMs);
              waiter = (m) => {
                clearTimeout(t);
                res(parseStun(m));
              };
              sock.send(msg, port, host);
            }),
          close: () => sock.close(),
        }),
      );
      return;
    }
    const sock = transport === 'tls' ? tls.connect({ host, port, servername, rejectUnauthorized: false }) : net.connect({ host, port });
    let buf = Buffer.alloc(0);
    let waiter = null;
    sock.on('data', (c) => {
      buf = Buffer.concat([buf, c]);
      while (buf.length >= 20) {
        const total = 20 + buf.readUInt16BE(2);
        if (buf.length < total) break;
        const m = buf.subarray(0, total);
        buf = buf.subarray(total);
        waiter?.(m);
      }
    });
    const timer = setTimeout(() => reject(new Error(`${transport} connect timeout`)), timeoutMs);
    sock.on('error', (e) => reject(e));
    sock.on(transport === 'tls' ? 'secureConnect' : 'connect', () => {
      clearTimeout(timer);
      resolve({
        request: (msg) =>
          new Promise((res) => {
            const t = setTimeout(() => res(null), timeoutMs);
            waiter = (m) => {
              clearTimeout(t);
              res(parseStun(m));
            };
            sock.write(msg);
          }),
        close: () => sock.destroy(),
      });
    });
  });
}

/**
 * Allocate with (username, password); then one CreatePermission per peer.
 * Returns { challenge: <first status>, allocate: 'ok' | <error code> | null, permissions: { ip: 'ok' | code | null } }.
 */
export async function turnProbe({ transport, host, port, username, password, peers = [], servername, requestedTransport = 17 }) {
  const ch = await turnChannel({ transport, host, port, servername });
  try {
    // REQUESTED-TRANSPORT: 17 = UDP relay (RFC 5766); 6 = TCP relay (RFC 6062, refused under `no-tcp-relay`).
    const reqTransport = stunAttr(ATTR.REQ_TRANSPORT, Buffer.from([requestedTransport, 0, 0, 0]));
    const first = await ch.request(stunMessage(0x0003, [reqTransport]));
    if (!first) return { challenge: null, allocate: null, permissions: {} };
    if (first.cls === 2) return { challenge: 'ok-without-auth', allocate: 'ok', permissions: {} };
    const realm = first.attrs[ATTR.REALM]?.toString('utf8') ?? '';
    const nonce = first.attrs[ATTR.NONCE];
    const key = crypto.createHash('md5').update(`${username}:${realm}:${password}`).digest();
    const authAttrs = () => [
      stunAttr(ATTR.USERNAME, Buffer.from(username)),
      stunAttr(ATTR.REALM, Buffer.from(realm)),
      stunAttr(ATTR.NONCE, nonce),
    ];
    const alloc = await ch.request(stunMessage(0x0003, [reqTransport, ...authAttrs()], key));
    const allocate = !alloc ? null : alloc.cls === 2 ? 'ok' : alloc.error;
    const permissions = {};
    if (allocate === 'ok') {
      for (const ip of peers) {
        const r = await ch.request(stunMessage(0x0008, [stunAttr(ATTR.XOR_PEER, xorPeer(ip)), ...authAttrs()], key));
        permissions[ip] = !r ? null : r.cls === 2 ? 'ok' : r.error;
      }
    }
    return { challenge: first.error, realm, allocate, permissions };
  } finally {
    ch.close();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Scenarios (CLI)
// ---------------------------------------------------------------------------------------------------------------

/** Registers `listeners` (each { user, authUser, password }), then places `call` and reports who got an INVITE. */
async function isolation({ host, port, origin, domain, listeners, caller, target, extraHeaders, waitMs = 5000 }) {
  const uas = [];
  try {
    const regs = {};
    for (const l of listeners) {
      const ua = await openUa({ host, port, origin, domain, user: l.user });
      uas.push([l.user, ua]);
      regs[l.user] = (await ua.register({ authUser: l.authUser, password: l.password })).statuses;
    }
    const callerUa = await openUa({ host, port, origin, domain, user: caller.user });
    uas.push([caller.user, callerUa]);
    const call = callerUa.invite({ target, authUser: caller.authUser, password: caller.password, extraHeaders, timeoutMs: waitMs + 3000 });
    await sleep(waitMs);
    const callResult = await call;
    const received = {};
    for (const [user, ua] of uas) {
      received[user] = ua.incoming
        .filter((m) => m.method === 'INVITE')
        .map((m) => ({
          ruri: m.ruri,
          azHeaders: m.headers.filter(([k]) => /^x-az-/i.test(k)).map(([k, v]) => `${k}: ${v}`),
          // M2: what the callee is told about the caller.
          from: m.get('From') ?? null,
          identityHeaders: m.headers
            .filter(([k]) => /^(p-asserted-identity|p-preferred-identity|remote-party-id)$/i.test(k))
            .map(([k, v]) => `${k}: ${v}`),
        }));
    }
    return { registrations: regs, call: callResult, received };
  } finally {
    for (const [, ua] of uas) ua.ws.close();
  }
}

/** Compact view of a final response (null on timeout) plus the provisional statuses seen before it. */
function replySummary(tx) {
  const f = tx.final;
  return {
    status: f?.status ?? null,
    reason: f?.reason ?? null,
    server: f ? (f.get('Server') ?? f.get('User-Agent') ?? null) : null,
    provisional: tx.all.filter((m) => m.status < 200).map((m) => m.status),
  };
}

/**
 * F2a: in-dialog requests (To-tag set, Route to Kamailio itself) for a dialog that never existed. Unauthenticated
 * on purpose: the in-dialog route runs before AUTH, so the dialog check is the only gate.
 */
async function forgedInDialog({ host, port, origin, domain, servername, requests, timeoutMs = 4000 }) {
  const ua = await openUa({ host, port, origin, domain, servername, user: `devtest-${rand(4)}` });
  try {
    const out = [];
    for (const r of requests) {
      const tx = await ua.send({
        method: r.method,
        ruri: r.ruri,
        to: `<sip:${r.toUser ?? 'devtest-1002'}@${domain}>;tag=forged${rand(4)}`,
        cseq: 2,
        headers: [`Route: ${r.route}`, `Contact: ${ua.contact}`],
        timeoutMs,
      });
      // The real UA would ACK a non-2xx INVITE final; keep the transaction tidy.
      if (r.method === 'INVITE' && tx.final && tx.final.status >= 300) ua.ackNon2xx(tx, r.ruri, tx.final);
      out.push({ method: r.method, ...replySummary(tx) });
    }
    return { results: out };
  } finally {
    ua.ws.close();
  }
}

/**
 * F2b: a real authenticated call to `target` (9196), ACKed along the reversed Record-Route (RFC 3261 12.1.2),
 * then in-dialog INFOs on the same WS connection. `sink` (host:port) is a foreign next hop that must never be used.
 * Cases: control (FS contact), A (R-URI = sink), B (R-URI = FS contact + extra Route to sink), C (FS IP, port 5080),
 * control2, then BYE.
 */
async function dialogNextHop({ host, port, origin, domain, servername, user, authUser, password, target, sink, timeoutMs = 6000 }) {
  const ua = await openUa({ host, port, origin, domain, servername, user });
  try {
    const ruri = `sip:${target}@${domain}`;
    const callId = rand(12);
    const fromTag = rand(6);
    const sdp = webrtcSdp(localIp());
    const headers = [`Contact: ${ua.contact}`];
    let tx = await ua.send({ method: 'INVITE', ruri, callId, fromTag, cseq: 1, headers, body: sdp, timeoutMs: 8000 });
    const invite = [tx.final?.status ?? null];
    if (tx.final && tx.final.status >= 300) ua.ackNon2xx(tx, ruri, tx.final);
    const challenge = tx.final?.get('WWW-Authenticate') ?? tx.final?.get('Proxy-Authenticate');
    if (!challenge) return { invite };
    const hdr = tx.final.status === 401 ? 'Authorization' : 'Proxy-Authorization';
    const auth = digestHeader({ challenge, method: 'INVITE', uri: ruri, username: authUser, password });
    tx = await ua.send({
      method: 'INVITE',
      ruri,
      callId,
      fromTag,
      cseq: 2,
      headers: [...headers, `${hdr}: ${auth}`],
      body: sdp,
      timeoutMs: 10000,
    });
    invite.push(tx.final?.status ?? null);
    const ok = tx.final;
    if (!ok || ok.status !== 200) {
      if (ok && ok.status >= 300) ua.ackNon2xx(tx, ruri, ok);
      return { invite };
    }
    const routeSet = ok
      .all('Record-Route')
      .flatMap((v) => v.split(/,(?=\s*<)/).map((s) => s.trim()))
      .reverse();
    const contact = /<([^>]+)>/.exec(ok.get('Contact') ?? '')?.[1] ?? '';
    const to = ok.get('To');
    const route = (extra = []) => {
      const set = [...routeSet, ...extra];
      return set.length ? [`Route: ${set.join(', ')}`] : [];
    };
    let cseq = 3;
    const inDialog = async (method, rUri, routeHdrs) =>
      replySummary(
        await ua.send({
          method,
          ruri: rUri,
          callId,
          fromTag,
          to,
          cseq: cseq++,
          headers: [...routeHdrs, `Contact: ${ua.contact}`],
          timeoutMs,
        }),
      );
    await ua.send({
      method: 'ACK',
      ruri: contact,
      callId,
      fromTag,
      to,
      cseq: 2,
      headers: [...route(), `Contact: ${ua.contact}`],
      expectReply: false,
    });
    await sleep(500);
    const cases = {};
    cases.control = await inDialog('INFO', contact, route());
    cases.A = await inDialog('INFO', `sip:x@${sink}`, route());
    cases.B = await inDialog('INFO', contact, route([`<sip:${sink};lr>`]));
    cases.C = await inDialog('INFO', contact.replace(/@([^;>:]+)(:\d+)?/, '@$1:5080'), route());
    cases.control2 = await inDialog('INFO', contact, route());
    cases.bye = await inDialog('BYE', contact, route());
    return { invite, routeSet, contact, cases };
  } finally {
    ua.ws.close();
  }
}

function waitStdinGo() {
  return new Promise((resolve, reject) => {
    let buf = '';
    let settled = false;
    process.stdin.setEncoding('utf8');
    const onData = (chunk) => {
      buf += chunk;
      if (buf.includes('\n')) {
        settled = true;
        process.stdin.off('data', onData);
        process.stdin.off('end', onEnd);
        resolve(buf.trim() === 'GO');
      }
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      process.stdin.off('data', onData);
      reject(new Error('stdin closed before GO'));
    };
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.resume();
  });
}

/** Authenticates an INVITE, sends ACK on 200, and returns dialog state (`callId`, `fromTag`, `to`, `contact`, `routeSet`, `cseq`). */
async function openEstablishedDialog(ua, { domain, authUser, password, target, timeoutMs = 10000, extraHeaders = [] }) {
  const ruri = `sip:${target}@${domain}`;
  const callId = rand(12);
  const fromTag = rand(6);
  const sdp = webrtcSdp(localIp());
  // `extraHeaders` (M2): e.g. forged P-Asserted-Identity on both INVITEs.
  const headers = [`Contact: ${ua.contact}`, ...extraHeaders];
  let tx = await ua.send({ method: 'INVITE', ruri, callId, fromTag, cseq: 1, headers, body: sdp, timeoutMs });
  const invite = [tx.final?.status ?? null];
  if (tx.final && tx.final.status >= 300) ua.ackNon2xx(tx, ruri, tx.final);
  const challenge = tx.final?.get('WWW-Authenticate') ?? tx.final?.get('Proxy-Authenticate');
  if (!challenge) return { invite };
  const hdr = tx.final.status === 401 ? 'Authorization' : 'Proxy-Authorization';
  const auth = digestHeader({ challenge, method: 'INVITE', uri: ruri, username: authUser, password });
  tx = await ua.send({
    method: 'INVITE',
    ruri,
    callId,
    fromTag,
    cseq: 2,
    headers: [...headers, `${hdr}: ${auth}`],
    body: sdp,
    timeoutMs,
  });
  invite.push(tx.final?.status ?? null);
  const ok = tx.final;
  if (!ok || ok.status !== 200) {
    if (ok && ok.status >= 300) ua.ackNon2xx(tx, ruri, ok);
    return { invite };
  }
  const routeSet = ok
    .all('Record-Route')
    .flatMap((v) => v.split(/,(?=\s*<)/).map((s) => s.trim()))
    .reverse();
  const contact = /<([^>]+)>/.exec(ok.get('Contact') ?? '')?.[1] ?? '';
  const to = ok.get('To');
  const routeHeaders = routeSet.length ? [`Route: ${routeSet.join(', ')}`] : [];
  await ua.send({
    method: 'ACK',
    ruri: contact,
    callId,
    fromTag,
    to,
    cseq: 2,
    headers: [...routeHeaders, `Contact: ${ua.contact}`],
    expectReply: false,
  });
  return { invite, callId, fromTag, to, contact, routeHeaders, cseq: 3 };
}

/**
 * Interactive 9196 dialog (F5 revoked-during-call & dialplan uuid_dump). Establishes the call (and optionally
 * registers a listener first for 1001->1002 bridging), prints PROBE_READY, waits for stdin GO, sleeps `holdMs`,
 * runs optional post-revoke checks (`checkAfterRevoke`), and BYEs.
 */
async function dialAndHold({
  host,
  port,
  origin,
  domain,
  servername,
  user,
  authUser,
  password,
  target,
  listener,
  holdMs = 0,
  checkAfterRevoke = false,
  extraHeaders = [],
}) {
  const uas = [];
  if (listener) {
    const lUa = await openUa({ host, port, origin, domain, servername, user: listener.user });
    uas.push(lUa);
    // Override INVITE handler on listener so it answers with 200 OK + SDP!
    lUa.onMessage = (text) => {
      const msg = parseSip(text);
      if (msg.isResponse) return WsUa.prototype.onMessage.call(lUa, text);
      lUa.incoming.push(msg);
      if (msg.method === 'OPTIONS') lUa.reply(msg, 200, 'OK');
      else if (msg.method === 'INVITE') {
        const sdp = webrtcSdp(localIp());
        const lines = ['SIP/2.0 200 OK'];
        for (const v of msg.all('Via')) lines.push(`Via: ${v}`);
        for (const r of msg.all('Record-Route')) lines.push(`Record-Route: ${r}`);
        lines.push(`From: ${msg.get('From')}`);
        const to = msg.get('To') ?? '';
        lines.push(`To: ${/;tag=/.test(to) ? to : `${to};tag=${rand(4)}`}`);
        lines.push(
          `Call-ID: ${msg.get('Call-ID')}`,
          `CSeq: ${msg.get('CSeq')}`,
          `Contact: ${lUa.contact}`,
          'Content-Type: application/sdp',
          `Content-Length: ${Buffer.byteLength(sdp)}`,
          '',
          sdp,
        );
        lUa.ws.send(lines.join('\r\n'));
      } else if (msg.method === 'BYE' || msg.method === 'CANCEL') {
        lUa.reply(msg, 200, 'OK');
      }
    };
    await lUa.register({ authUser: listener.authUser, password: listener.password });
  }
  const ua = await openUa({ host, port, origin, domain, servername, user });
  uas.push(ua);
  try {
    const dlg = await openEstablishedDialog(ua, { domain, authUser, password, target, extraHeaders });
    if (!dlg.callId) return { invite: dlg.invite };
    process.stdout.write('PROBE_READY\n');
    const go = await waitStdinGo().catch(() => false);
    if (!go) return { invite: dlg.invite, aborted: true };
    if (holdMs > 0) await sleep(holdMs);
    const out = { invite: dlg.invite };
    if (checkAfterRevoke) {
      const infoTx = await ua.send({
        method: 'INFO',
        ruri: dlg.contact,
        callId: dlg.callId,
        fromTag: dlg.fromTag,
        to: dlg.to,
        cseq: dlg.cseq++,
        headers: [...dlg.routeHeaders, `Contact: ${ua.contact}`],
      });
      out.info = replySummary(infoTx);
      out.newInvite = (await ua.invite({ target, authUser, password })).statuses;
      out.reRegister = (await ua.register({ authUser, password })).statuses;
    }
    const byeTx = await ua.send({
      method: 'BYE',
      ruri: dlg.contact,
      callId: dlg.callId,
      fromTag: dlg.fromTag,
      to: dlg.to,
      cseq: dlg.cseq++,
      headers: [...dlg.routeHeaders, `Contact: ${ua.contact}`],
    });
    out.bye = replySummary(byeTx);
    return out;
  } finally {
    for (const u of uas) u.ws.close();
  }
}

/**
 * F2 (spec 21 §11.3): establishes a 9196 dialog on UA1, then opens a second WSS connection (UA2) and tries to
 * send BYE into that dialog (same user + forged From) -> expects 403 and dialog still alive; then UA1 sends
 * INFO (200) and BYE (200).
 */
async function f2DialogHijack({ host, port, origin, domain, servername, user, authUser, password, forgedUser, target = '9196' }) {
  const ua1 = await openUa({ host, port, origin, domain, servername, user });
  const ua2 = await openUa({ host, port, origin, domain, servername, user });
  try {
    const dlg = await openEstablishedDialog(ua1, { domain, authUser, password, target });
    if (!dlg.callId) return { invite: dlg.invite };

    const hijackSame = replySummary(
      await ua2.send({
        method: 'BYE',
        ruri: dlg.contact,
        callId: dlg.callId,
        fromTag: dlg.fromTag,
        to: dlg.to,
        cseq: 99,
        headers: [...dlg.routeHeaders, `Contact: ${ua2.contact}`],
      }),
    );
    const hijackForged = replySummary(
      await ua2.send({
        method: 'BYE',
        ruri: dlg.contact,
        from: forgedUser,
        callId: dlg.callId,
        fromTag: dlg.fromTag,
        to: dlg.to,
        cseq: 100,
        headers: [...dlg.routeHeaders, `Contact: ${ua2.contact}`],
      }),
    );
    const legitInfo = replySummary(
      await ua1.send({
        method: 'INFO',
        ruri: dlg.contact,
        callId: dlg.callId,
        fromTag: dlg.fromTag,
        to: dlg.to,
        cseq: dlg.cseq++,
        headers: [...dlg.routeHeaders, `Contact: ${ua1.contact}`],
      }),
    );
    const legitBye = replySummary(
      await ua1.send({
        method: 'BYE',
        ruri: dlg.contact,
        callId: dlg.callId,
        fromTag: dlg.fromTag,
        to: dlg.to,
        cseq: dlg.cseq++,
        headers: [...dlg.routeHeaders, `Contact: ${ua1.contact}`],
      }),
    );
    return { invite: dlg.invite, hijackSame, hijackForged, legitInfo, legitBye };
  } finally {
    ua1.ws.close();
    ua2.ws.close();
  }
}

/**
 * Sends in-dialog requests of one user's live 9196 call. `headers` may use {CALLID}/{FTAG}/{TTAG}: they become a SECOND
 * live dialog, of the same user (`other: 'own'`) or of `victim` on another socket (`other: 'victim'`).
 */
async function inDialogRequests({ host, port, origin, domain, servername, user, authUser, password, victim, requests }) {
  const ua = await openUa({ host, port, origin, domain, servername, user });
  const ua2 = await openUa({ host, port, origin, domain, servername, user: victim.user });
  const tagOf = (to) => /;tag=([^;>\s]+)/.exec(to)?.[1] ?? '';
  const bye = (u, d) =>
    u.send({ method: 'BYE', ruri: d.contact, callId: d.callId, fromTag: d.fromTag, to: d.to, cseq: d.cseq + 100, headers: [...d.routeHeaders, `Contact: ${u.contact}`] });
  try {
    const own = await openEstablishedDialog(ua, { domain, authUser, password, target: '9196' });
    const own2 = await openEstablishedDialog(ua, { domain, authUser, password, target: '9196' });
    const vic = await openEstablishedDialog(ua2, { domain, authUser: victim.authUser, password: victim.password, target: '9196' });
    if (!own.callId || !own2.callId || !vic.callId) return { setup: [own.invite, own2.invite, vic.invite] };
    const statuses = [];
    for (const r of requests) {
      await new Promise((res) => setTimeout(res, 250)); // stay well under pike (30 requests per 2 s)
      const o = r.other === 'victim' ? vic : own2;
      const fill = (h) => h.replaceAll('{CALLID}', o.callId).replaceAll('{FTAG}', o.fromTag).replaceAll('{TTAG}', tagOf(o.to));
      const tx = await ua.send({
        method: r.method,
        ruri: own.contact,
        callId: own.callId,
        fromTag: own.fromTag,
        to: own.to,
        cseq: own.cseq++,
        headers: [...own.routeHeaders, `Contact: ${ua.contact}`, ...r.headers.map(fill)],
        timeoutMs: 4000,
      });
      statuses.push(tx.final?.status ?? null);
    }
    for (const [u, d] of [[ua, own], [ua, own2], [ua2, vic]]) await bye(u, d);
    return { setup: 'ok', statuses };
  } finally {
    ua.ws.close();
    ua2.ws.close();
  }
}

/** Opens `count` 9196 calls of one user without hanging up in between; returns each call's final status. */
async function simultaneousCalls({ host, port, origin, domain, servername, user, authUser, password, count }) {
  const ua = await openUa({ host, port, origin, domain, servername, user });
  const open = [];
  const statuses = [];
  try {
    for (let i = 0; i < count; i++) {
      const d = await openEstablishedDialog(ua, { domain, authUser, password, target: '9196' });
      statuses.push(d.invite.at(-1));
      if (d.callId) open.push(d);
    }
    for (const d of open) {
      await ua.send({ method: 'BYE', ruri: d.contact, callId: d.callId, fromTag: d.fromTag, to: d.to, cseq: d.cseq, headers: [...d.routeHeaders, `Contact: ${ua.contact}`] });
    }
    return { statuses };
  } finally {
    ua.ws.close();
  }
}

async function wsBurst({ host, port, origin, servername = 'localhost', count = 301 }) {
  const statuses = [];
  for (let i = 0; i < count; i++) {
    const r = await wsOpen({ host, port, origin, servername, timeoutMs: 4000 });
    r.ws?.close();
    statuses.push(r.status);
  }
  return { statuses };
}

function eslConnectProbe({ host, port = 8021, timeoutMs = 4000 }) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let raw = '';
    let connected = false;
    let done = false;
    const finish = (extra = {}) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve({ connected, raw, ...extra });
    };
    const timer = setTimeout(() => finish({ timeout: true }), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      connected = true;
    });
    sock.on('data', (chunk) => {
      raw += chunk;
      if (raw.includes('\n\n')) finish();
    });
    sock.on('close', () => finish({ closed: true }));
    sock.on('error', (e) => finish({ error: e.code ?? e.message }));
  });
}

/** Listens on UDP `port` for `durationMs`; prints SINK_READY first so a caller can sequence on it. */
function udpSink({ port = 5060, durationMs = 20000 }) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const datagrams = [];
    sock.on('message', (m, r) => datagrams.push({ from: `${r.address}:${r.port}`, startLine: String(m).split('\r\n')[0] }));
    sock.bind(port, () => {
      process.stdout.write('SINK_READY\n');
      setTimeout(() => {
        sock.close();
        resolve({ datagrams });
      }, durationMs);
    });
  });
}

/** A response to `msg` with OUR To tag (a dialog-forming UAS needs a stable tag), Record-Route copied. */
function uasReply(ua, msg, status, reason, tag, body = '') {
  const lines = [`SIP/2.0 ${status} ${reason}`];
  for (const v of msg.all('Via')) lines.push(`Via: ${v}`);
  for (const r of msg.all('Record-Route')) lines.push(`Record-Route: ${r}`);
  lines.push(`From: ${msg.get('From')}`, `To: ${msg.get('To')};tag=${tag}`, `Call-ID: ${msg.get('Call-ID')}`, `CSeq: ${msg.get('CSeq')}`);
  lines.push(`Contact: ${ua.contact}`);
  if (body) lines.push('Content-Type: application/sdp');
  lines.push(`Content-Length: ${Buffer.byteLength(body)}`, '', body);
  ua.ws.send(lines.join('\r\n'));
}

/**
 * L5: a forked FreeSWITCH -> browser INVITE. Two devices register the SAME SIP user; device A only rings (180),
 * device B answers (200 after `answerDelayMs`). The caller dials `target`. Then A, which never answered, sends an
 * in-dialog BYE built from the INVITE it received (its own To tag): Kamailio must refuse it (403), since only the
 * answering connection owns the dialog. Finally B's BYE must succeed (200).
 */
async function forkAnswer({ host, port, origin, domain, servername, callee, caller, target, answerDelayMs = 1500 }) {
  const uas = [];
  try {
    const devA = await openUa({ host, port, origin, domain, servername, user: callee.user });
    const devB = await openUa({ host, port, origin, domain, servername, user: callee.user });
    uas.push(devA, devB);
    const tagA = rand(4);
    const tagB = rand(4);
    let invA = null;
    let invB = null;
    devA.onInvite = (msg) => {
      invA ??= msg;
      uasReply(devA, msg, 180, 'Ringing', tagA);
    };
    devB.onInvite = (msg) => {
      invB ??= msg;
      uasReply(devB, msg, 180, 'Ringing', tagB);
      setTimeout(() => uasReply(devB, msg, 200, 'OK', tagB, webrtcSdp(localIp())), answerDelayMs);
    };
    const registrations = {
      A: (await devA.register({ authUser: callee.authUser, password: callee.password, expires: 120 })).statuses,
      B: (await devB.register({ authUser: callee.authUser, password: callee.password, expires: 120 })).statuses,
    };
    const callerUa = await openUa({ host, port, origin, domain, servername, user: caller.user });
    uas.push(callerUa);
    const dlg = await openEstablishedDialog(callerUa, { domain, authUser: caller.authUser, password: caller.password, target });
    await sleep(500);
    const out = { registrations, invite: dlg.invite, aGotInvite: Boolean(invA), bGotInvite: Boolean(invB) };
    if (!dlg.callId || !invA || !invB) return out;

    const inDialogFrom = (ua, inv, tag) => {
      const fsContact = /<([^>]+)>/.exec(inv.get('Contact') ?? '')?.[1] ?? '';
      const rr = inv.all('Record-Route').flatMap((v) => v.split(/,(?=\s*<)/).map((s) => s.trim()));
      return ua.send({
        method: 'BYE',
        ruri: fsContact,
        from: callee.user,
        fromTag: tag,
        to: inv.get('From'),
        callId: inv.get('Call-ID'),
        cseq: 1,
        headers: [...(rr.length ? [`Route: ${rr.join(', ')}`] : []), `Contact: ${ua.contact}`],
      });
    };
    out.aInDialog = replySummary(await inDialogFrom(devA, invA, tagA));
    out.aConfirmedHijack = replySummary(await inDialogFrom(devA, invA, tagB));
    out.bBye = replySummary(await inDialogFrom(devB, invB, tagB));
    // Unregister both devices so the shared fixture AoR is clean for later suites.
    out.unregister = {
      A: (await devA.register({ authUser: callee.authUser, password: callee.password, expires: 0 })).statuses,
      B: (await devB.register({ authUser: callee.authUser, password: callee.password, expires: 0 })).statuses,
    };
    return out;
  } finally {
    for (const ua of uas) ua.ws.close();
  }
}

export async function runProbe(req) {
  switch (req.cmd) {
    case 'fork-answer':
      return forkAnswer(req);
    case 'forged-in-dialog':
      return forgedInDialog(req);
    case 'dialog-next-hop':
      return dialogNextHop(req);
    case 'udp-sink':
      return udpSink(req);
    case 'tls-versions': {
      const results = {};
      for (const v of req.versions ?? ['TLSv1', 'TLSv1.1', 'TLSv1.2', 'TLSv1.3']) {
        results[v] = await tlsHandshake({ ...req, version: v });
        await sleep(50);
      }
      return { results };
    }
    case 'ws-upgrade': {
      const r = await wsOpen(req);
      r.ws?.close();
      return { tcpConnected: r.tcpConnected, status: r.status, statusLine: r.statusLine, headers: r.headers, error: r.error };
    }
    case 'ws-burst':
      return wsBurst(req);
    case 'dial-and-hold':
      return dialAndHold(req);
    case 'simultaneous-calls':
      return simultaneousCalls(req);
    case 'in-dialog-requests':
      return inDialogRequests(req);
    case 'f2-dialog-hijack':
      return f2DialogHijack(req);
    case 'esl-connect':
      return eslConnectProbe(req);
    case 'register': {
      // req.attempts: [{ user, authUser, password, wrongPasswordRetries, freshConnection, expires }]
      const out = [];
      let ua = null;
      try {
        for (const a of req.attempts) {
          if (!ua || a.freshConnection || ua.ws.closed) {
            ua?.ws.close();
            const opened = await wsOpen({ ...req, origin: req.origin });
            if (opened.status !== 101) {
              out.push({ statuses: [null], upgrade: opened.status ?? opened.error });
              ua = null;
              continue;
            }
            ua = new WsUa(opened.ws, { domain: req.domain, user: a.user });
          }
          ua.user = a.user;
          const r = await ua.register({ ...a, timeoutMs: a.timeoutMs ?? req.timeoutMs ?? 4000 });
          out.push({ statuses: r.statuses, reason: r.last?.reason ?? null, contact: r.last?.get('Contact') ?? null });
        }
      } finally {
        ua?.ws.close();
      }
      return { attempts: out };
    }
    case 'invite': {
      const ua = await openUa(req);
      try {
        return await ua.invite(req);
      } finally {
        ua.ws.close();
      }
    }
    case 'isolation':
      return isolation(req);
    case 'udp-sip':
      return udpSip(req);
    case 'turn': {
      const out = {};
      for (const t of req.transports) out[t.transport] = await turnProbe({ ...req, ...t }).catch((e) => ({ error: String(e) }));
      return out;
    }
    default:
      throw new Error(`unknown probe cmd ${req.cmd}`);
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const req = JSON.parse(process.env.PROBE_JSON ?? '{}');
  runProbe(req)
    .then((r) => {
      process.stdout.write(`PROBE_RESULT ${JSON.stringify(r)}\n`);
      process.exit(0);
    })
    .catch((e) => {
      process.stdout.write(`PROBE_RESULT ${JSON.stringify({ probeError: String(e?.stack ?? e) })}\n`);
      process.exit(0);
    });
}
