// L-g unit test (spec 21 §11.4): the redactor scrubs a synthetic Playwright trace. Node's built-in runner:
//   node --test tests/e2e/support/redact-traces.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import JSZip from 'jszip';
import { findLeaks, redactDir, redactText } from './redact-traces.mjs';

const FIXTURE_PW = 'Fx7-very-secret-fixture-password';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSIsInR5cCI6ImFjY2VzcyJ9.c2lnbmF0dXJlLXNpZ25hdHVyZQ';
const RT = 'v1.00000000-0000-4000-8000-00000000d001.QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGk';
const SIP_PW = 'c2lwLXBhc3N3b3JkLWhtYWM=';
const TURN_PW = 'dHVybi1jcmVkZW50aWFsLWhtYWM=';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x01, 0x02]);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'azid-redact-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

async function syntheticTrace(file) {
  const zip = new JSZip();
  zip.file(
    'trace.trace',
    [
      JSON.stringify({
        type: 'before',
        method: 'fill',
        params: { selector: 'internal:label="Password"s', strict: true, value: 'typed-password-xyz' },
      }),
      JSON.stringify({
        type: 'before',
        method: 'fill',
        params: { selector: 'internal:label="Email"s', value: 'devtest-1001@example.invalid' },
      }),
      JSON.stringify({
        type: 'console',
        text: `REGISTER sip:azidtalk.local SIP/2.0\r\nAuthorization: Digest username="1764000000:devtest-1001", realm="azidtalk.local", nonce="abc", uri="sip:azidtalk.local", response="0123456789abcdef0123456789abcdef", algorithm=MD5\r\nCSeq: 2 REGISTER`,
      }),
    ].join('\n'),
  );
  zip.file(
    'trace.network',
    JSON.stringify({
      snapshot: {
        request: {
          url: 'http://localhost:4000/auth/login',
          headers: [
            { name: 'Authorization', value: `Bearer ${JWT}` },
            { name: 'Cookie', value: `azid_rt=${RT}` },
          ],
          postData: { text: JSON.stringify({ email: 'devtest-1001@example.invalid', password: FIXTURE_PW }) },
        },
        response: { headers: [{ name: 'set-cookie', value: `azid_rt=${RT}; HttpOnly; Secure; SameSite=Strict; Path=/auth` }] },
      },
    }),
  );
  zip.file(
    'resources/0f00.json',
    JSON.stringify({
      accessToken: JWT,
      sip: { username: '1764000000:devtest-1001', password: SIP_PW, uri: 'sip:devtest-1001@azidtalk.local' },
      turn: { urls: ['turns:localhost:5349?transport=tcp'], username: '1764000000:devtest-1001', credential: TURN_PW },
    }),
  );
  zip.file('resources/image.png', PNG);
  zip.file('.env', `JWT_SECRET=${FIXTURE_PW}`);
  writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
}

test('redactDir scrubs every credential-bearing field of a synthetic trace and drops forbidden files', async () => {
  const dir = path.join(tmp, 'output');
  mkdirSync(path.join(dir, 'test-results', 'x'), { recursive: true });
  const traceFile = path.join(dir, 'test-results', 'x', 'trace.zip');
  await syntheticTrace(traceFile);
  writeFileSync(path.join(dir, '.env'), `DEV_FIXTURE_PASSWORD=${FIXTURE_PW}\n`);
  writeFileSync(path.join(dir, 'test-results', 'dev.key'), '-----BEGIN PRIVATE KEY-----\n');
  writeFileSync(path.join(dir, 'test-results', 'x', 'error-context.md'), `- textbox "Password": ${FIXTURE_PW}\n`);

  const report = await redactDir(dir, { secrets: [FIXTURE_PW] });
  assert.deepEqual(report.leaks, []);
  assert.equal(existsSync(path.join(dir, '.env')), false, '.env deleted');
  assert.equal(existsSync(path.join(dir, 'test-results', 'dev.key')), false, 'key deleted');

  const zip = await JSZip.loadAsync(readFileSync(traceFile));
  assert.equal(zip.file('.env'), null, '.env inside the zip dropped');
  const all = [];
  for (const name of ['trace.trace', 'trace.network', 'resources/0f00.json']) all.push(await zip.file(name).async('string'));
  const text = all.join('\n') + readFileSync(path.join(dir, 'test-results', 'x', 'error-context.md'), 'utf8');
  for (const secret of [FIXTURE_PW, JWT, RT, SIP_PW, TURN_PW, 'typed-password-xyz', '0123456789abcdef0123456789abcdef']) {
    assert.equal(text.includes(secret), false, `secret survived (rule for a value of length ${secret.length})`);
  }
  assert.deepEqual(findLeaks(text, [FIXTURE_PW]), []);
  // Non-secret data is kept, so the trace stays useful.
  assert.match(text, /devtest-1001@example\.invalid/);
  assert.match(text, /"username":"1764000000:devtest-1001"/);
  assert.match(text, /CSeq: 2 REGISTER/);
  assert.deepEqual(await zip.file('resources/image.png').async('nodebuffer'), PNG, 'binary entries untouched');
});

test('redactText is idempotent and findLeaks flags unredacted input', () => {
  const raw = `{"password":"${FIXTURE_PW}"} Bearer ${JWT} azid_rt=${RT}`;
  assert.ok(findLeaks(raw, [FIXTURE_PW]).length >= 3);
  const once = redactText(raw, [FIXTURE_PW]);
  assert.equal(redactText(once, [FIXTURE_PW]), once);
  assert.deepEqual(findLeaks(once, [FIXTURE_PW]), []);
});

test('an unreadable zip is deleted (fail closed)', async () => {
  const dir = path.join(tmp, 'broken');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'trace.zip'), 'not a zip');
  const report = await redactDir(dir, { secrets: [] });
  assert.equal(existsSync(path.join(dir, 'trace.zip')), false);
  assert.equal(report.deleted.length, 1);
});
