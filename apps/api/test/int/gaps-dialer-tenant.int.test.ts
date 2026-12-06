// QA gap tests for the dialer's database reads and dial check (Sprint 8 tasks 8.3 to 8.9, vault 28 section 5 and vault 29).
// The dialer has no HTTP request, so each read runs under `withTenant`. Real PostgreSQL with FORCE RLS: a tenant cannot read
// another tenant's campaign, contact or caller-ID DID, the dial check is blocked only by its own tenant's lists, and a
// number it cannot normalize is never dialed.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { PrismaService } from '../../src/database/prisma.service.js';
import {
  PrismaDialerCampaignDirectory,
  PrismaDncChecker,
  PrismaOwnedDidDirectory,
} from '../../src/modules/dialer/dialer-directory.js';
import { asOwner, ownerPool, resetDb, seedTenants, type PgPool, type Seed } from '../helpers/db.js';
import { describeDb, TEST_DATABASE_URL } from '../helpers/env.js';

const DNC_A = '+15550199';
const CLEAN = '+15550100';
const VOICEMAIL = 'tone_stream://%(400,200,440)';

describeDb('gap: the dialer reads and the dial check are tenant-scoped (vault 28 section 5, vault 29)', () => {
  let owner: PgPool;
  let prisma: PrismaService;
  let seed: Seed;
  const CAMP_A = randomUUID();
  const CAMP_B = randomUUID();
  const CONTACT_A = randomUUID();
  const DID_A_ON = randomUUID();
  const DID_A_OFF = randomUUID();

  beforeAll(async () => {
    owner = ownerPool();
    prisma = new PrismaService({ connectionString: TEST_DATABASE_URL });
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await owner?.end();
  });

  beforeEach(async () => {
    await resetDb(owner);
    seed = await seedTenants(owner);
    const A = seed.A.id;
    const B = seed.B.id;
    await asOwner(owner, A, async (c) => {
      await c.query(`INSERT INTO campaigns (id, tenant_id, name, voicemail_audio, updated_at) VALUES ($1, $2, 'A campaign', $3, now())`, [
        CAMP_A,
        A,
        VOICEMAIL,
      ]);
      await c.query(`INSERT INTO campaign_contacts (id, tenant_id, campaign_id, phone, first_name) VALUES ($1, $2, $3, $4, 'Ada')`, [
        CONTACT_A,
        A,
        CAMP_A,
        CLEAN,
      ]);
      await c.query(`INSERT INTO dnc_numbers (tenant_id, phone) VALUES ($1, $2)`, [A, DNC_A]);
      await c.query(
        `INSERT INTO did_numbers (id, tenant_id, tenant_slug, number, enabled, updated_at)
         VALUES ($1, $3, $4, '+15550177', true, now()), ($2, $3, $4, '+15550178', false, now())`,
        [DID_A_ON, DID_A_OFF, A, seed.A.slug],
      );
    });
    await asOwner(owner, B, async (c) => {
      await c.query(`INSERT INTO campaigns (id, tenant_id, name, voicemail_audio, updated_at) VALUES ($1, $2, 'B campaign', $3, now())`, [
        CAMP_B,
        B,
        VOICEMAIL,
      ]);
    });
  });

  it('the dialer reads a campaign and a contact only inside its own tenant', async () => {
    const dir = new PrismaDialerCampaignDirectory(prisma);
    expect(await dir.findCampaign(seed.A.id, CAMP_A)).toMatchObject({ id: CAMP_A, name: 'A campaign', status: 'DRAFT' });
    expect(await dir.findCampaign(seed.B.id, CAMP_A)).toBeNull();
    expect(await dir.findContact(seed.A.id, CONTACT_A)).toMatchObject({ id: CONTACT_A, phoneNumber: CLEAN, fullName: 'Ada' });
    expect(await dir.findContact(seed.B.id, CONTACT_A)).toBeNull();
    // Positive control for tenant B, so the nulls above are not just an empty read.
    expect(await dir.findCampaign(seed.B.id, CAMP_B)).toMatchObject({ id: CAMP_B, name: 'B campaign' });
  });

  it('a caller ID is usable only when it is an enabled DID of the same tenant', async () => {
    const dids = new PrismaOwnedDidDirectory(prisma);
    expect(await dids.resolveOwnedDid(seed.A.id, DID_A_ON)).toBe('+15550177');
    expect(await dids.resolveOwnedDid(seed.B.id, DID_A_ON)).toBeNull();
    expect(await dids.resolveOwnedDid(seed.A.id, DID_A_OFF)).toBeNull();
  });

  it('the dial check is blocked only by its own tenant lists, and never dials a number it cannot normalize', async () => {
    const dnc = new PrismaDncChecker(prisma);
    expect(await dnc.isSuppressed(seed.A.id, CAMP_A, DNC_A)).toBe(true);
    expect(await dnc.isSuppressed(seed.B.id, CAMP_B, DNC_A)).toBe(false);
    expect(await dnc.isSuppressed(seed.A.id, CAMP_A, CLEAN)).toBe(false);
    expect(await dnc.isSuppressed(seed.A.id, CAMP_A, 'call me')).toBe(true);
  });
});
