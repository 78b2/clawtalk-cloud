// Sprint 9 number provisioning: the stateful in-memory NumberProvider double (the only provider the tests use).
import { describe, expect, it } from 'vitest';
import type { InventoryNumber } from '@azidtalk/shared-types';
import { InMemoryNumberProvider } from '../../src/modules/numbers/in-memory-number-provider.js';
import { NumberNotOwnedError, NumberUnavailableError } from '../../src/modules/numbers/number-provider.port.js';

const price = { amount: '1.00', currency: 'USD' };
const free = { amount: '0.00', currency: 'USD' };
const us = (numberE164: string, areaCode: string): InventoryNumber => ({
  numberE164,
  countryCode: 'US',
  areaCode,
  locality: 'Testville',
  numberType: 'LOCAL',
  monthlyPrice: price,
  setupPrice: free,
});
const gb = (numberE164: string): InventoryNumber => ({
  numberE164,
  countryCode: 'GB',
  areaCode: null,
  locality: null,
  numberType: 'LOCAL',
  monthlyPrice: { amount: '2.50', currency: 'USD' },
  setupPrice: free,
});

const seed = () => [us('+15550100', '555'), us('+15550101', '555'), us('+12125550199', '212'), gb('+447700900001')];

describe('InMemoryNumberProvider (Sprint 9 test double)', () => {
  it('search returns only available numbers of the requested country, with prices', async () => {
    const p = new InMemoryNumberProvider(seed());
    const found = await p.search({ countryCode: 'US', limit: 20 });
    expect(found.map((n) => n.numberE164).sort()).toEqual(['+12125550199', '+15550100', '+15550101']);
    expect(found[0]!.monthlyPrice).toEqual(price);
    expect((await p.search({ countryCode: 'GB', limit: 20 })).map((n) => n.numberE164)).toEqual(['+447700900001']);
  });

  it('search filters by area code, by digit prefix, and honours the limit', async () => {
    const p = new InMemoryNumberProvider(seed());
    expect((await p.search({ countryCode: 'US', areaCode: '212', limit: 20 })).map((n) => n.numberE164)).toEqual(['+12125550199']);
    expect((await p.search({ countryCode: 'US', prefix: '1555', limit: 20 })).map((n) => n.numberE164).sort()).toEqual([
      '+15550100',
      '+15550101',
    ]);
    expect(await p.search({ countryCode: 'US', limit: 1 })).toHaveLength(1);
  });

  it('order moves a number from inventory to owned, and a second order of it fails without changing state', async () => {
    const p = new InMemoryNumberProvider(seed());
    const owned = await p.order('+15550100');
    expect(owned).toEqual({ numberE164: '+15550100', countryCode: 'US' });
    expect((await p.listOwned()).map((n) => n.numberE164)).toEqual(['+15550100']);
    expect((await p.search({ countryCode: 'US', limit: 20 })).map((n) => n.numberE164)).not.toContain('+15550100');
    expect(await p.quote('+15550100')).toBeNull();

    await expect(p.order('+15550100')).rejects.toBeInstanceOf(NumberUnavailableError);
    expect(await p.listOwned()).toHaveLength(1);
  });

  it('ordering a number that is not in inventory fails with NumberUnavailableError', async () => {
    const p = new InMemoryNumberProvider(seed());
    await expect(p.order('+15559999999')).rejects.toBeInstanceOf(NumberUnavailableError);
    expect(await p.listOwned()).toEqual([]);
  });

  it('release returns an owned number to inventory, and releasing a number not owned fails', async () => {
    const p = new InMemoryNumberProvider(seed());
    await p.order('+15550101');
    await p.release('+15550101');
    expect(await p.listOwned()).toEqual([]);
    expect((await p.search({ countryCode: 'US', areaCode: '555', limit: 20 })).map((n) => n.numberE164)).toContain('+15550101');
    await expect(p.release('+15550101')).rejects.toBeInstanceOf(NumberNotOwnedError);
  });

  it('quote returns the price of an available number and null when it is not orderable', async () => {
    const p = new InMemoryNumberProvider(seed());
    expect((await p.quote('+447700900001'))?.monthlyPrice).toEqual({ amount: '2.50', currency: 'USD' });
    expect(await p.quote('+15559999999')).toBeNull();
  });

  it('keeps its state per instance', async () => {
    const a = new InMemoryNumberProvider(seed());
    const b = new InMemoryNumberProvider(seed());
    await a.order('+15550100');
    expect(await b.quote('+15550100')).not.toBeNull();
  });
});
