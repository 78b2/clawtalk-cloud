// Public quote (RFQ) form: validation, honeypot, per-IP rate limit, and hashed-IP storage.
import { createHash } from 'node:crypto';
import { HttpException, BadRequestException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { PublicContactService } from '../../src/modules/public-contact/public-contact.service.js';

const VALID = {
  name: 'Sara Ali',
  company: 'Acme Co',
  email: 'Sara@Acme.example',
  phone: '+962790000000',
  message: 'We need a contact center for 20 agents.',
};

function build(allowed = true) {
  const executeRaw = vi.fn(async (..._args: unknown[]) => 1);
  const consume = vi.fn(async (..._args: unknown[]) => ({ allowed }));
  const prisma = { $executeRaw: executeRaw } as unknown as ConstructorParameters<typeof PublicContactService>[0];
  const limiter = { consume } as unknown as ConstructorParameters<typeof PublicContactService>[1];
  return { service: new PublicContactService(prisma, limiter), executeRaw, consume };
}

describe('PublicContactService.submit', () => {
  it('stores a valid request with the IP hashed, never raw', async () => {
    const { service, executeRaw, consume } = build();
    const receipt = await service.submit('203.0.113.7', VALID);
    expect(receipt).toEqual({ status: 'received' });
    expect(consume).toHaveBeenCalledOnce();
    const expectedHash = createHash('sha256').update('203.0.113.7').digest('hex');
    expect(consume.mock.calls[0]?.[1]).toBe(expectedHash);
    expect(executeRaw).toHaveBeenCalledOnce();
    const values = (executeRaw.mock.calls[0] as unknown as unknown[]).slice(1);
    expect(values).toContain(expectedHash);
    expect(values).not.toContain('203.0.113.7');
    expect(values).toContain('sara@acme.example');
  });

  it('stores null phone when phone is empty', async () => {
    const { service, executeRaw } = build();
    await service.submit('198.51.100.1', { ...VALID, phone: '' });
    const values = (executeRaw.mock.calls[0] as unknown as unknown[]).slice(1);
    expect(values).toContain(null);
  });

  it('answers 429 when the per-IP limit is exhausted and stores nothing', async () => {
    const { service, executeRaw } = build(false);
    await expect(service.submit('198.51.100.2', VALID)).rejects.toBeInstanceOf(HttpException);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('rejects a message shorter than 10 characters with bad_request', async () => {
    const { service, executeRaw } = build();
    await expect(service.submit('198.51.100.3', { ...VALID, message: 'hi' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('rejects an invalid email', async () => {
    const { service } = build();
    await expect(service.submit('198.51.100.4', { ...VALID, email: 'not-an-email' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('rejects unknown fields (strict object)', async () => {
    const { service } = build();
    await expect(service.submit('198.51.100.5', { ...VALID, role: 'admin' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('answers received without storing when the honeypot is filled', async () => {
    const { service, executeRaw } = build();
    const receipt = await service.submit('198.51.100.6', { ...VALID, website: 'http://spam.example' });
    expect(receipt).toEqual({ status: 'received' });
    expect(executeRaw).not.toHaveBeenCalled();
  });
});
