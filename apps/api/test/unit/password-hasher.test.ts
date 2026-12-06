// Spec 21 D7 & §11.1 PasswordHasher (U) — Node 26 built-in `crypto.argon2('argon2id', ...)`.
//
// CONTRACT (QA, Sprint 3) for WP1 (`apps/api/src/modules/auth/password-hasher.ts`):
// - Pure module: MUST NOT import any `@nestjs/*` package (so `prisma/seed-dev.ts` can import it directly).
// - Exports `ARGON2ID_PARAMS = { memory: 19456, passes: 2, parallelism: 1, tagLength: 32, saltLength: 16 }`.
// - Exports `deriveArgon2idRaw(opts)` returning `Promise<Buffer>` using `node:crypto` `argon2`.
// - Exports `class PasswordHasher`:
//     hash(password: string): Promise<string>    // PHC `$argon2id$v=19$m=19456,t=2,p=1$<salt>$<tag>`
//     verify(password: string, phc: string): Promise<boolean>  // timingSafeEqual, false on mismatch/malformed
//     needsRehash(phc: string): boolean
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { ARGON2ID_PARAMS, PasswordHasher, deriveArgon2idRaw } from '../../src/modules/auth/password-hasher.js';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('3 PasswordHasher (D7)', () => {
  it('has no NestJS imports (pure Node crypto)', () => {
    const src = readFileSync(path.resolve(here, '..', '..', 'src', 'modules', 'auth', 'password-hasher.ts'), 'utf8');
    expect(src).not.toMatch(/@nestjs\//);
    expect(src).toContain('timingSafeEqual');
  });

  it('matches the RFC 9106 §7.4 Argon2id known-answer test (with secret and associated data)', async () => {
    // RFC 9106 §7.4 Argon2id test vector:
    //   p=4, T=32, m=32, t=3, v=0x13, P=0x01*32, S=0x02*16, K=0x03*8, X=0x04*12
    const tag = await deriveArgon2idRaw({
      message: Buffer.alloc(32, 0x01),
      nonce: Buffer.alloc(16, 0x02),
      secret: Buffer.alloc(8, 0x03),
      associatedData: Buffer.alloc(12, 0x04),
      parallelism: 4,
      tagLength: 32,
      memory: 32,
      passes: 3,
    });
    expect(tag.toString('hex')).toBe('0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659');
  });

  it('PHC round-trip uses D7 parameters (m=19456, t=2, p=1, 16-byte salt, 32-byte tag)', async () => {
    expect(ARGON2ID_PARAMS).toEqual({ memory: 19456, passes: 2, parallelism: 1, tagLength: 32, saltLength: 16 });
    const hasher = new PasswordHasher();
    const phc1 = await hasher.hash('correct horse battery staple');
    const phc2 = await hasher.hash('correct horse battery staple');
    expect(phc1).not.toBe(phc2); // unique random salt
    expect(phc1).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    expect(await hasher.verify('correct horse battery staple', phc1)).toBe(true);
    expect(hasher.needsRehash(phc1)).toBe(false);
  });

  it('wrong password -> false; non-argon2id or malformed PHC -> false without throwing', async () => {
    const hasher = new PasswordHasher();
    const phc = await hasher.hash('secret-password-1');
    expect(await hasher.verify('wrong-password-1', phc)).toBe(false);
    for (const bad of [
      '',
      'not-a-real-hash',
      '$argon2i$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      '$2b$10$abcdefghijklmnopqrstuvABCDEFGHIJKLMNOPQRSTUVWXYZ01234',
      '$argon2id$v=19$m=19456,t=2,p=1$short$short',
      '$argon2id$v=19$m=0,t=0,p=0$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      '$argon2id$v=18$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ]) {
      await expect(hasher.verify('secret-password-1', bad), bad).resolves.toBe(false);
    }
  });

  it('`needsRehash` returns true when parameters, version, or lengths change', async () => {
    const hasher = new PasswordHasher();
    const phc = await hasher.hash('pw');
    expect(hasher.needsRehash(phc)).toBe(false);
    expect(hasher.needsRehash(phc.replace('m=19456', 'm=16384'))).toBe(true);
    expect(hasher.needsRehash(phc.replace('t=2', 't=3'))).toBe(true);
    expect(hasher.needsRehash(phc.replace('p=1', 'p=2'))).toBe(true);
    expect(hasher.needsRehash(phc.replace('v=19', 'v=16'))).toBe(true);
    expect(hasher.needsRehash('garbage')).toBe(true);
  });

  it('comparison uses `crypto.timingSafeEqual`', async () => {
    const cryptoMod = await import('node:crypto');
    const spy = vi.spyOn(cryptoMod.default, 'timingSafeEqual');
    const hasher = new PasswordHasher();
    const phc = await hasher.hash('timing-check');
    spy.mockClear();
    expect(await hasher.verify('timing-check', phc)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockClear();
    expect(await hasher.verify('wrong', phc)).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
