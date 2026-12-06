// Spec 21 §11.4 L-g: unit test for the Playwright trace redactor on a synthetic trace zip.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterAll, describe, expect, it } from 'vitest';
// Contract (WP10, tests/e2e/support/redact-traces.mjs): `redactTracesInDir(dir)` -> `{ files, rewritten, deleted, leaks }`,
// throws when a leak survives; `redactText(text, secrets?)` scrubs one text by rule (plus literal secrets).
import { redactText, redactTracesInDir } from '../e2e/support/redact-traces.mjs';

describe('3 L-g Playwright trace redactor', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it('scrubs password, Authorization, Cookie/Set-Cookie azid_rt, accessToken, SIP Digest and sip.password/turn.credential from a synthetic trace zip', async () => {
    const secrets = [
      'super-secret-login-pw',
      'eyJhbGciOiJIUzI1NiJ9.access-token-secret.sig',
      'v1.00000000-0000-4000-8000-00000000d001.AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd',
      'sip-hmac-secret-pw-12345',
      'turn-hmac-secret-cred-67890',
      'deadbeefcafebabe1234567890abcdef',
    ];

    const traceJsonl = [
      JSON.stringify({
        type: 'action',
        params: { text: JSON.stringify({ email: 'devtest-1001@example.invalid', password: secrets[0] }) },
      }),
      JSON.stringify({
        type: 'websocket',
        frame:
          'REGISTER sip:azidtalk.local SIP/2.0\r\nAuthorization: Digest username="1764:devtest-1001", realm="azidtalk.local", nonce="abc", uri="sip:azidtalk.local", response="' +
          secrets[5] +
          '"\r\nContent-Length: 0\r\n\r\n',
      }),
      JSON.stringify({
        type: 'websocket',
        frame: `INVITE sip:9196@azidtalk.local SIP/2.0\r\nProxy-Authorization: Digest username="1764:devtest-1001", response="${secrets[5]}"\r\n\r\n`,
      }),
    ].join('\n');

    const networkJsonl = [
      JSON.stringify({
        type: 'resource-snapshot',
        snapshot: {
          request: {
            url: 'http://localhost:4000/auth/login',
            headers: [
              { name: 'Content-Type', value: 'application/json' },
              { name: 'Authorization', value: `Bearer ${secrets[1]}` },
              { name: 'Cookie', value: `azid_rt=${secrets[2]}; other=ok` },
            ],
            postData: { text: JSON.stringify({ email: 'devtest-1001@example.invalid', password: secrets[0] }) },
          },
          response: {
            status: 200,
            headers: [{ name: 'Set-Cookie', value: `azid_rt=${secrets[2]}; HttpOnly; Secure; SameSite=Strict; Path=/auth` }],
            content: {
              text: JSON.stringify({
                accessToken: secrets[1],
                user: { id: 'u1' },
              }),
            },
          },
        },
      }),
      JSON.stringify({
        type: 'resource-snapshot',
        snapshot: {
          response: {
            status: 200,
            content: {
              text: JSON.stringify({
                sip: { username: '1764:devtest-1001', password: secrets[3], realm: 'azidtalk.local' },
                turn: { urls: ['turn:127.0.0.1:3478'], username: '1764:devtest-1001', credential: secrets[4] },
              }),
            },
          },
        },
      }),
    ].join('\n');

    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const zip = new JSZip();
    zip.file('trace.trace', traceJsonl);
    zip.file('trace.network', networkJsonl);
    zip.file('resources/screenshot.png', fakePng);
    const inputBuf = await zip.generateAsync({ type: 'nodebuffer' });

    const dir = mkdtempSync(path.join(os.tmpdir(), 'azid-trace-redact-'));
    dirs.push(dir);
    const zipPath = path.join(dir, 'nested', 'trace.zip');
    await import('node:fs').then((fs) => fs.mkdirSync(path.dirname(zipPath), { recursive: true }));
    writeFileSync(zipPath, inputBuf);

    // Fail closed: an unreadable zip is deleted, and a `.env` file never survives into the artifact.
    writeFileSync(path.join(dir, 'broken.zip'), 'not a zip');
    writeFileSync(path.join(dir, '.env'), 'JWT_SECRET=whatever-secret-value\n');

    const report = (await redactTracesInDir(dir)) as { files: number; rewritten: number; deleted: string[]; leaks: string[] };
    expect(report.files).toBe(3);
    expect(report.leaks).toEqual([]);
    // trace.trace and trace.network are rewritten; the PNG is binary and untouched.
    expect(report.rewritten).toBe(2);
    expect(report.deleted.map((d) => path.basename(d.split(' ')[0]!)).sort()).toEqual(['.env', 'broken.zip']);
    expect(existsSync(path.join(dir, 'broken.zip'))).toBe(false);
    expect(existsSync(path.join(dir, '.env'))).toBe(false);

    const outZip = await JSZip.loadAsync(readFileSync(zipPath));
    const outTrace = await outZip.file('trace.trace')!.async('string');
    const outNetwork = await outZip.file('trace.network')!.async('string');
    const outPng = await outZip.file('resources/screenshot.png')!.async('nodebuffer');

    // Every secret is gone; non-secret structure and binary PNG remain intact.
    for (const secret of secrets) {
      expect(outTrace, `secret leaked in trace.trace: ${secret}`).not.toContain(secret);
      expect(outNetwork, `secret leaked in trace.network: ${secret}`).not.toContain(secret);
    }
    expect(outTrace).toContain('[REDACTED]');
    expect(outNetwork).toContain('[REDACTED]');
    expect(outNetwork).toContain('devtest-1001@example.invalid');
    expect(outNetwork).toContain('1764:devtest-1001');
    expect(outPng.equals(fakePng)).toBe(true);

    // Direct buffer helper also works and raw HTTP/SIP headers are scrubbed.
    const raw = [
      'Authorization: Bearer my-bearer-secret',
      'Authorization: Digest username="1:u", response="abc123"',
      'Set-Cookie: azid_rt=v1.tid.secretval; HttpOnly; Path=/auth',
      'Cookie: azid_rt=v1.tid.secretval',
    ].join('\r\n');
    const scrubbedRaw = redactText(raw);
    for (const s of ['my-bearer-secret', 'abc123', 'v1.tid.secretval']) {
      expect(scrubbedRaw).not.toContain(s);
    }
    // Positive control: text without credentials passes through unchanged.
    const benign = 'REGISTER sip:azidtalk.local SIP/2.0\r\nContact: <sip:devtest-1001@x;transport=ws>;expires=300';
    expect(redactText(benign)).toBe(benign);
  });
});
