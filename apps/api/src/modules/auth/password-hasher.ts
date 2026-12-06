import crypto from 'node:crypto';

/** OWASP Argon2id baseline parameters pinned for Sprint 3 (spec 21 D7). */
export const ARGON2ID_PARAMS = {
  memory: 19456,
  passes: 2,
  parallelism: 1,
  tagLength: 32,
  saltLength: 16,
} as const;

export interface DeriveArgon2idOptions {
  message: string | Buffer;
  nonce: Buffer;
  secret?: Buffer;
  associatedData?: Buffer;
  parallelism: number;
  tagLength: number;
  memory: number;
  passes: number;
}

const PHC_RE = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

function encodeB64NoPad(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/, '');
}

interface ParsedPhc {
  memory: number;
  passes: number;
  parallelism: number;
  salt: Buffer;
  tag: Buffer;
}

function parsePhc(phc: string): ParsedPhc | null {
  if (typeof phc !== 'string') return null;
  const m = PHC_RE.exec(phc);
  if (!m) return null;
  const memory = Number(m[1]);
  const passes = Number(m[2]);
  const parallelism = Number(m[3]);
  if (
    !Number.isSafeInteger(memory) ||
    !Number.isSafeInteger(passes) ||
    !Number.isSafeInteger(parallelism) ||
    memory < 8 * parallelism ||
    passes < 1 ||
    parallelism < 1
  ) {
    return null;
  }
  const salt = Buffer.from(m[4]!, 'base64');
  const tag = Buffer.from(m[5]!, 'base64');
  if (salt.length < 8 || tag.length < 16) return null;
  if (encodeB64NoPad(salt) !== m[4] || encodeB64NoPad(tag) !== m[5]) return null;
  return { memory, passes, parallelism, salt, tag };
}

/**
 * Low-level Node 26 `crypto.argon2('argon2id', ...)` wrapper (also exercised directly against RFC 9106 §7.4).
 * Pure Node crypto module with no NestJS dependencies so CLI seed scripts can import it directly.
 */
export function deriveArgon2idRaw(opts: DeriveArgon2idOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.argon2(
      'argon2id',
      {
        message: opts.message,
        nonce: opts.nonce,
        secret: opts.secret,
        associatedData: opts.associatedData,
        parallelism: opts.parallelism,
        tagLength: opts.tagLength,
        memory: opts.memory,
        passes: opts.passes,
      },
      (err, derivedKey) => {
        if (err) return reject(err);
        resolve(derivedKey);
      },
    );
  });
}

/**
 * Password hashing service producing standard PHC Argon2id strings using Node 26 built-in `crypto.argon2`.
 */
export class PasswordHasher {
  async hash(password: string): Promise<string> {
    const salt = crypto.randomBytes(ARGON2ID_PARAMS.saltLength);
    const derived = await deriveArgon2idRaw({
      message: password,
      nonce: salt,
      memory: ARGON2ID_PARAMS.memory,
      passes: ARGON2ID_PARAMS.passes,
      parallelism: ARGON2ID_PARAMS.parallelism,
      tagLength: ARGON2ID_PARAMS.tagLength,
    });
    const { memory, passes, parallelism } = ARGON2ID_PARAMS;
    return `$argon2id$v=19$m=${memory},t=${passes},p=${parallelism}$${encodeB64NoPad(salt)}$${encodeB64NoPad(derived)}`;
  }

  async verify(password: string, phc: string): Promise<boolean> {
    const parsed = parsePhc(phc);
    if (!parsed) return false;
    try {
      const derived = await deriveArgon2idRaw({
        message: password,
        nonce: parsed.salt,
        memory: parsed.memory,
        passes: parsed.passes,
        parallelism: parsed.parallelism,
        tagLength: parsed.tag.length,
      });
      if (derived.length !== parsed.tag.length) return false;
      return crypto.timingSafeEqual(derived, parsed.tag);
    } catch {
      return false;
    }
  }

  /** True when `phc` is a well-formed argon2id v19 PHC string that `verify` would actually derive against. */
  canVerify(phc: string): boolean {
    return parsePhc(phc) !== null;
  }

  needsRehash(phc: string): boolean {
    const parsed = parsePhc(phc);
    if (!parsed) return true;
    return (
      parsed.memory !== ARGON2ID_PARAMS.memory ||
      parsed.passes !== ARGON2ID_PARAMS.passes ||
      parsed.parallelism !== ARGON2ID_PARAMS.parallelism ||
      parsed.salt.length !== ARGON2ID_PARAMS.saltLength ||
      parsed.tag.length !== ARGON2ID_PARAMS.tagLength
    );
  }
}
