import type { IncomingMessage } from 'node:http';
import { PayloadTooLargeException, UnsupportedMediaTypeException } from '@nestjs/common';

/** Media types the contact-list upload accepts (the CSV text itself, UTF-8). */
const CSV_MEDIA_TYPES = ['text/csv', 'text/plain'] as const;

/** The global JSON parser caps at 16 kB, so the CSV route reads its raw body itself, with its own cap (task 8.2). */
export function assertCsvMediaType(req: IncomingMessage): void {
  const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (!(CSV_MEDIA_TYPES as readonly string[]).includes(type)) {
    throw new UnsupportedMediaTypeException({ error: 'unsupported_media_type' });
  }
}

/**
 * Reads the request body as UTF-8 text, refusing more than `maxBytes` with 413. Past the cap the rest of the body is
 * still drained (up to twice the cap) so the client sees the 413 rather than a reset connection; beyond that the
 * request is cut off.
 */
export async function readCappedText(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > maxBytes) {
      tooLarge = true;
      if (total > maxBytes * 2) break;
      continue;
    }
    chunks.push(buf);
  }
  if (tooLarge) throw new PayloadTooLargeException({ error: 'payload_too_large' });
  return Buffer.concat(chunks).toString('utf8');
}
