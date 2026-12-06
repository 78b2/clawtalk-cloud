// Sprint 8 task 8.9: the dial check the dialer calls before every originate (tenant-wide and per-campaign DNC).
import type { Prisma } from '../../src/generated/prisma/client.js';
import { describe, expect, it, vi } from 'vitest';
import { checkDialableInTx } from '../../src/modules/campaigns/dnc-check.js';

interface FakeTxOptions {
  tenantDnc?: string[];
  campaignDnc?: Array<{ campaignId: string; phone: string }>;
}

function fakeTx({ tenantDnc = [], campaignDnc = [] }: FakeTxOptions) {
  const dncNumber = {
    findFirst: vi.fn(({ where }: { where: { phone: string } }) =>
      Promise.resolve(tenantDnc.includes(where.phone) ? { id: 'd1' } : null),
    ),
  };
  const campaignDncDelegate = {
    findFirst: vi.fn(({ where }: { where: { campaignId: string; phone: string } }) =>
      Promise.resolve(campaignDnc.some((r) => r.campaignId === where.campaignId && r.phone === where.phone) ? { id: 'c1' } : null),
    ),
  };
  return { tx: { dncNumber, campaignDnc: campaignDncDelegate } as unknown as Prisma.TransactionClient, dncNumber, campaignDncDelegate };
}

const CAMPAIGN = '11111111-2222-4333-8444-555555555555';
const OTHER = '66666666-7777-4888-8999-aaaaaaaaaaaa';

describe('8.9 dial check (checkDialableInTx)', () => {
  it('lets a number through when neither list holds it', async () => {
    const { tx } = fakeTx({});
    await expect(checkDialableInTx(tx, CAMPAIGN, '+15550199000')).resolves.toEqual({ dialable: true });
  });

  it('blocks a number on the tenant-wide list, whichever campaign asks', async () => {
    const { tx } = fakeTx({ tenantDnc: ['+15550199000'] });
    await expect(checkDialableInTx(tx, CAMPAIGN, '+15550199000')).resolves.toEqual({ dialable: false, block: 'TENANT_DNC' });
  });

  it('blocks a number on the campaign list of that campaign only', async () => {
    const { tx } = fakeTx({ campaignDnc: [{ campaignId: CAMPAIGN, phone: '+15550199000' }] });
    await expect(checkDialableInTx(tx, CAMPAIGN, '+15550199000')).resolves.toEqual({ dialable: false, block: 'CAMPAIGN_DNC' });
    await expect(checkDialableInTx(tx, OTHER, '+15550199000')).resolves.toEqual({ dialable: true });
  });

  it('normalizes the raw number before the lookup, so formatting cannot slip past the list', async () => {
    const { tx, dncNumber } = fakeTx({ tenantDnc: ['+15550199000'] });
    await expect(checkDialableInTx(tx, CAMPAIGN, '+1 (555) 019-9000')).resolves.toEqual({ dialable: false, block: 'TENANT_DNC' });
    expect(dncNumber.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { phone: '+15550199000' } }));
  });

  it('fails closed for a number that cannot be normalized, without querying', async () => {
    const { tx, dncNumber, campaignDncDelegate } = fakeTx({});
    await expect(checkDialableInTx(tx, CAMPAIGN, 'call me maybe')).resolves.toEqual({ dialable: false, block: 'INVALID_NUMBER' });
    expect(dncNumber.findFirst).not.toHaveBeenCalled();
    expect(campaignDncDelegate.findFirst).not.toHaveBeenCalled();
  });
});
