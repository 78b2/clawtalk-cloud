// A tiny RESP2 client over node:net for the Redis ACL / revocation tests. Deliberately independent of ioredis
// (the implementation's client), so a client bug can't hide an ACL bug. Test infrastructure only.
import net from 'node:net';

export type RespValue = string | number | null | RespValue[] | { error: string };

function encode(args: string[]): string {
  return `*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('')}`;
}

/** Parses one RESP value from `buf` at `pos`; returns [value, nextPos] or undefined when incomplete. */
function parse(buf: Buffer, pos: number): [RespValue, number] | undefined {
  const eol = buf.indexOf('\r\n', pos);
  if (eol === -1) return undefined;
  const type = String.fromCharCode(buf[pos]!);
  const line = buf.toString('utf8', pos + 1, eol);
  const next = eol + 2;
  switch (type) {
    case '+':
      return [line, next];
    case '-':
      return [{ error: line }, next];
    case ':':
      return [Number(line), next];
    case '$': {
      const len = Number(line);
      if (len === -1) return [null, next];
      if (buf.length < next + len + 2) return undefined;
      return [buf.toString('utf8', next, next + len), next + len + 2];
    }
    case '*': {
      const n = Number(line);
      if (n === -1) return [null, next];
      const items: RespValue[] = [];
      let p = next;
      for (let i = 0; i < n; i++) {
        const r = parse(buf, p);
        if (!r) return undefined;
        items.push(r[0]);
        p = r[1];
      }
      return [items, p];
    }
    default:
      throw new Error(`bad RESP type ${type}`);
  }
}

export class Resp {
  private buf = Buffer.alloc(0);
  private waiters: Array<(v: RespValue) => void> = [];

  private constructor(private readonly sock: net.Socket) {
    sock.on('data', (c: Buffer) => {
      this.buf = Buffer.concat([this.buf, c]);
      for (;;) {
        const r = parse(this.buf, 0);
        if (!r) break;
        this.buf = this.buf.subarray(r[1]);
        this.waiters.shift()?.(r[0]);
      }
    });
  }

  static connect(host: string, port: number, timeoutMs = 5000): Promise<Resp> {
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host, port });
      const t = setTimeout(() => {
        sock.destroy();
        reject(new Error(`redis connect timeout ${host}:${port}`));
      }, timeoutMs);
      sock.once('connect', () => {
        clearTimeout(t);
        resolve(new Resp(sock));
      });
      sock.once('error', (e) => {
        clearTimeout(t);
        reject(e);
      });
    });
  }

  /** Connects to the host/port of a redis:// URL (no AUTH). */
  static fromUrl(url: string): Promise<Resp> {
    const u = new URL(url);
    return Resp.connect(u.hostname, Number(u.port || 6379));
  }

  cmd(...args: string[]): Promise<RespValue> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`redis timeout: ${args[0]}`)), 5000);
      this.waiters.push((v) => {
        clearTimeout(t);
        resolve(v);
      });
      this.sock.write(encode(args));
    });
  }

  close(): void {
    this.sock.destroy();
  }
}

export const isErr = (v: RespValue): v is { error: string } => typeof v === 'object' && v !== null && !Array.isArray(v) && 'error' in v;
export const errText = (v: RespValue): string => (isErr(v) ? v.error : JSON.stringify(v));
