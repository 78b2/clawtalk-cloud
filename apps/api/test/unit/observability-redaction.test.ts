// Sprint 12 log redaction: whatever the logger prints, a Bearer token, a password field, a message body and a phone
// number never reach stdout or stderr. The test captures the real output of the logger, not the helper alone.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedactingLogger, redactLogText } from '../../src/common/observability/log-redaction.js';

const SECRETS = [
  'eyJhbGciOiJIUzI1NiJ9.payload-secret.sig',
  'hunter2-very-secret',
  'Hello there, this is the message body',
  'refresh-token-value-123',
  '+15550123456',
];

describe('redactLogText', () => {
  it('replaces a Bearer token, whatever its case or padding', () => {
    const out = redactLogText('auth failed: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload-secret.sig== trailing');
    expect(out).not.toContain('payload-secret');
    expect(out).toContain('Bearer [REDACTED]');
    expect(redactLogText('bearer abc.def')).not.toContain('abc.def');
  });

  it('replaces the value of a password, secret, token or cookie field in JSON and in key=value text', () => {
    expect(redactLogText('{"email":"a@b.test","password":"hunter2-very-secret"}')).not.toContain('hunter2-very-secret');
    expect(redactLogText("passwordHash='$argon2id$v=19$abc'")).not.toContain('argon2id');
    expect(redactLogText('refreshToken=refresh-token-value-123&x=1')).not.toContain('refresh-token-value-123');
    expect(redactLogText('{"accessToken":"refresh-token-value-123"}')).not.toContain('refresh-token-value-123');
  });

  it('replaces a message body, whether it is a JSON field or a key=value pair', () => {
    expect(redactLogText('{"to":"inbox","body":"Hello there, this is the message body"}')).not.toContain('message body');
    expect(redactLogText('messageBody=Hello there, this is the message body')).not.toContain('message body');
  });

  it('replaces an E.164 phone number, with or without a plus sign in the text', () => {
    expect(redactLogText('caller +15550123456 hung up')).not.toContain('15550123456');
    expect(redactLogText('caller +15550123456 hung up')).toContain('caller');
  });

  it('leaves ordinary log text unchanged', () => {
    expect(redactLogText('supervisor.intervention {"outcome":"started","mode":"listen"}')).toBe(
      'supervisor.intervention {"outcome":"started","mode":"listen"}',
    );
  });
});

describe('RedactingLogger (captured output)', () => {
  let stdout = '';
  let stderr = '';
  const spies: Array<{ mockRestore: () => void }> = [];

  beforeEach(() => {
    stdout = '';
    stderr = '';
    spies.push(
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
        stdout += String(chunk);
        return true;
      }),
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
        stderr += String(chunk);
        return true;
      }),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  it('prints the message, but never a token, a password, a body or a phone number, on stdout, stderr or in a stack', () => {
    const logger = new RedactingLogger('Test', { colors: false });

    logger.log(`request failed Authorization: Bearer ${SECRETS[0]}`);
    logger.log({ email: 'a@b.test', password: SECRETS[1], body: SECRETS[2] });
    logger.warn(`refresh rejected refreshToken=${SECRETS[3]}`);
    logger.error(`call from ${SECRETS[4]} dropped`, `Error: boom Bearer ${SECRETS[0]}\n    at fn (file.ts:1:1)`);

    const captured = stdout + stderr;
    for (const secret of SECRETS) expect(captured).not.toContain(secret);
    expect(captured).toContain('request failed');
    expect(captured).toContain('refresh rejected');
    expect(captured).toContain('dropped');
    expect(captured).toContain('boom');
  });
});
