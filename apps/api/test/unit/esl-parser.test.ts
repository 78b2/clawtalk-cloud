// Spec 21 D19 & §11.1 ESL parser (U) — byte-level framing over `node:net`.
//
// CONTRACT (QA, Sprint 3) for WP4 (`apps/api/src/modules/telephony/esl/esl-parser.ts`):
// - Exports `EslFrame` (`{ headers: Record<string, string>; body: Buffer; textBody: string; json?: Record<string, unknown> }`)
//   and `class EslParser { push(chunk: Buffer): EslFrame[] }`.
// - Buffers raw bytes (not strings) until `\n\n` and exact `Content-Length` bytes, then decodes UTF-8.
import { describe, expect, it } from 'vitest';
import { EslParser } from '../../src/modules/telephony/esl/esl-parser.js';

const frameBytes = (headers: string[], body?: string | Buffer) => {
  const bodyBuf = body === undefined ? Buffer.alloc(0) : typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  const lines = bodyBuf.length > 0 ? [...headers, `Content-Length: ${bodyBuf.length}`] : headers;
  const head = Buffer.from(`${lines.join('\n')}\n\n`, 'utf8');
  return Buffer.concat([head, bodyBuf]);
};

describe('3 EslParser (D19)', () => {
  it('parses `auth/request`, `command/reply`, `api/response`, and `text/disconnect-notice`', () => {
    const parser = new EslParser();
    const stream = Buffer.concat([
      frameBytes(['Content-Type: auth/request']),
      frameBytes(['Content-Type: command/reply', 'Reply-Text: +OK accepted']),
      frameBytes(['Content-Type: api/response'], '+OK 0 total.\n'),
      frameBytes(['Content-Type: text/disconnect-notice', 'Content-Disposition: disconnect'], 'Disconnected, goodbye.\n'),
    ]);
    const frames = parser.push(stream);
    expect(frames).toHaveLength(4);
    expect(frames[0]!.headers['content-type']).toBe('auth/request');
    expect(frames[1]!.headers['reply-text']).toBe('+OK accepted');
    expect(frames[2]!.headers['content-type']).toBe('api/response');
    expect(frames[2]!.textBody).toBe('+OK 0 total.\n');
    expect(frames[3]!.headers['content-type']).toBe('text/disconnect-notice');
  });

  it('handles frames split across 1-byte/odd chunks and several frames in one chunk', () => {
    const f1 = frameBytes(['Content-Type: command/reply', 'Reply-Text: +OK Job-UUID: abc-123']);
    const payload = JSON.stringify({ 'Event-Name': 'HEARTBEAT', 'Core-UUID': 'fs-1' });
    const f2 = frameBytes(['Content-Type: text/event-json'], payload);
    const combined = Buffer.concat([f1, f2]);

    // 1-byte chunks
    const p1 = new EslParser();
    const out1 = [];
    for (let i = 0; i < combined.length; i++) out1.push(...p1.push(combined.subarray(i, i + 1)));
    expect(out1).toHaveLength(2);
    expect(out1[1]!.json).toEqual({ 'Event-Name': 'HEARTBEAT', 'Core-UUID': 'fs-1' });

    // Single chunk with both frames
    const p2 = new EslParser();
    expect(p2.push(combined)).toHaveLength(2);
  });

  it('decodes multi-byte UTF-8 split across chunk boundaries without corruption', () => {
    const parser = new EslParser();
    const jsonText = JSON.stringify({ 'Event-Name': 'CHANNEL_CREATE', 'Caller-Caller-ID-Name': 'José € 📞' });
    const raw = frameBytes(['Content-Type: text/event-json'], jsonText);
    // Split right inside the multi-byte UTF-8 sequence in the body.
    const euroByte = raw.indexOf(Buffer.from('€', 'utf8'));
    expect(euroByte).toBeGreaterThan(0);
    const partA = raw.subarray(0, euroByte + 1);
    const partB = raw.subarray(euroByte + 1);

    expect(parser.push(partA)).toEqual([]);
    const [frame] = parser.push(partB);
    expect(frame).toBeDefined();
    expect(frame!.json?.['Caller-Caller-ID-Name']).toBe('José € 📞');
  });

  it('respects Content-Length even when the body contains `\\n\\n`', () => {
    const parser = new EslParser();
    const bodyWithBlankLine = 'line 1\n\nline 2\n\nline 3';
    const raw = Buffer.concat([
      frameBytes(['Content-Type: api/response'], bodyWithBlankLine),
      frameBytes(['Content-Type: command/reply', 'Reply-Text: +OK']),
    ]);
    const frames = parser.push(raw);
    expect(frames).toHaveLength(2);
    expect(frames[0]!.textBody).toBe(bodyWithBlankLine);
    expect(frames[1]!.headers['reply-text']).toBe('+OK');
  });
});
