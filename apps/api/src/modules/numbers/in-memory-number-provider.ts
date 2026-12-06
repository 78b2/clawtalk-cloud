import type { InventoryNumber } from '@azidtalk/shared-types';
import {
  NumberNotOwnedError,
  NumberUnavailableError,
  type NumberProvider,
  type OwnedNumber,
  type SearchCriteria,
} from './number-provider.port.js';

const USD = (amount: string) => ({ amount, currency: 'USD' });

/** Fictional numbers (NANP 555-01xx and the Ofcom drama range): safe to show in dev and tests. */
export const DEV_SEED: readonly InventoryNumber[] = [
  ...['+15550100', '+15550101', '+15550102', '+15550103', '+15550104'].map((numberE164) => ({
    numberE164,
    countryCode: 'US',
    areaCode: '555',
    locality: 'Testville',
    numberType: 'LOCAL' as const,
    monthlyPrice: USD('1.00'),
    setupPrice: USD('0.00'),
  })),
  {
    numberE164: '+12125550199',
    countryCode: 'US',
    areaCode: '212',
    locality: 'Testville North',
    numberType: 'LOCAL',
    monthlyPrice: USD('1.00'),
    setupPrice: USD('0.00'),
  },
  {
    numberE164: '+447700900001',
    countryCode: 'GB',
    areaCode: null,
    locality: null,
    numberType: 'LOCAL',
    monthlyPrice: USD('2.50'),
    setupPrice: USD('0.00'),
  },
];

/**
 * Stateful test double of the carrier. Inventory is a fixed catalog and ownership is a separate set, so an order
 * moves a number out of inventory and a release moves it back. It never touches the network.
 */
export class InMemoryNumberProvider implements NumberProvider {
  private readonly catalog: ReadonlyMap<string, InventoryNumber>;
  private readonly owned = new Map<string, OwnedNumber>();

  constructor(seed: readonly InventoryNumber[] = DEV_SEED) {
    this.catalog = new Map(seed.map((n) => [n.numberE164, structuredClone(n)]));
  }

  /** Test helper: forgets every order and release, back to the seed inventory. */
  reset(): void {
    this.owned.clear();
  }

  search(criteria: SearchCriteria): Promise<InventoryNumber[]> {
    const found = this.inventory()
      .filter((n) => n.countryCode === criteria.countryCode)
      .filter((n) => criteria.areaCode === undefined || n.areaCode === criteria.areaCode)
      .filter((n) => criteria.prefix === undefined || n.numberE164.slice(1).startsWith(criteria.prefix))
      .sort((a, b) => a.numberE164.localeCompare(b.numberE164));
    return Promise.resolve(found.slice(0, criteria.limit).map((n) => structuredClone(n)));
  }

  quote(numberE164: string): Promise<InventoryNumber | null> {
    const n = this.available(numberE164);
    return Promise.resolve(n ? structuredClone(n) : null);
  }

  order(numberE164: string): Promise<OwnedNumber> {
    const n = this.available(numberE164);
    if (!n) return Promise.reject(new NumberUnavailableError(numberE164));
    const owned: OwnedNumber = { numberE164: n.numberE164, countryCode: n.countryCode };
    this.owned.set(numberE164, owned);
    return Promise.resolve({ ...owned });
  }

  release(numberE164: string): Promise<void> {
    if (!this.owned.delete(numberE164)) return Promise.reject(new NumberNotOwnedError(numberE164));
    return Promise.resolve();
  }

  listOwned(): Promise<OwnedNumber[]> {
    const list = [...this.owned.values()].map((o) => ({ ...o })).sort((a, b) => a.numberE164.localeCompare(b.numberE164));
    return Promise.resolve(list);
  }

  private available(numberE164: string): InventoryNumber | undefined {
    return this.owned.has(numberE164) ? undefined : this.catalog.get(numberE164);
  }

  private inventory(): InventoryNumber[] {
    return [...this.catalog.values()].filter((n) => !this.owned.has(n.numberE164));
  }
}
