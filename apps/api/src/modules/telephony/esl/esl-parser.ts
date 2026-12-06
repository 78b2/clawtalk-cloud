export interface EslFrame {
  headers: Record<string, string>;
  body: Buffer;
  textBody: string;
  json?: Record<string, unknown>;
}

interface SeparatorMatch {
  index: number;
  length: number;
}

function findHeaderTerminator(buf: Buffer): SeparatorMatch | null {
  const lf = buf.indexOf('\n\n');
  const crlf = buf.indexOf('\r\n\r\n');
  if (lf === -1 && crlf === -1) return null;
  if (lf !== -1 && (crlf === -1 || lf < crlf)) {
    return { index: lf, length: 2 };
  }
  return { index: crlf, length: 4 };
}

/**
 * Byte-level FreeSWITCH Event Socket protocol framer (spec 21 D19).
 * Accumulates raw `Buffer` bytes so multi-byte UTF-8 sequences and `Content-Length` bodies with blank lines
 * never split across TCP chunk boundaries.
 */
export class EslParser {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  push(chunk: Buffer): EslFrame[] {
    if (chunk.length > 0) {
      this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    }

    const frames: EslFrame[] = [];
    for (;;) {
      const sep = findHeaderTerminator(this.buffer);
      if (!sep) break;

      const headerBlock = this.buffer.subarray(0, sep.index).toString('utf8');
      const headers: Record<string, string> = {};
      for (const line of headerBlock.split(/\r?\n/)) {
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        const val = line.slice(colon + 1).trim();
        headers[name] = val;
      }

      const rawLen = headers['content-length'];
      const contentLength = rawLen !== undefined ? Number(rawLen) : 0;
      if (!Number.isInteger(contentLength) || contentLength < 0) {
        this.buffer = this.buffer.subarray(sep.index + sep.length);
        continue;
      }

      const bodyStart = sep.index + sep.length;
      const bodyEnd = bodyStart + contentLength;
      if (this.buffer.length < bodyEnd) break;

      const body = Buffer.from(this.buffer.subarray(bodyStart, bodyEnd));
      this.buffer = this.buffer.subarray(bodyEnd);

      const textBody = body.toString('utf8');
      let json: Record<string, unknown> | undefined;
      if (headers['content-type'] === 'text/event-json' && textBody.length > 0) {
        try {
          const parsed = JSON.parse(textBody) as unknown;
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            json = parsed as Record<string, unknown>;
          }
        } catch {
          json = undefined;
        }
      }

      frames.push({ headers, body, textBody, ...(json !== undefined ? { json } : {}) });
    }

    return frames;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}
