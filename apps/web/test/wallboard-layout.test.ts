// Sprint 7 task 7.9: wallboard widget order storage. The helpers must never throw, whatever the browser does with storage.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WIDGET_ORDER,
  getBrowserStorage,
  layoutStorageKey,
  moveWidget,
  normalizeWidgetOrder,
  readWidgetOrder,
  writeWidgetOrder,
  type LayoutStorage,
  type WidgetId,
} from '../src/components/wallboard/widget-layout';

const USER = 'u-sup-1';

function memoryStorage(initial: Record<string, string> = {}): LayoutStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => (key in data ? data[key]! : null),
    setItem: (key, value) => {
      data[key] = String(value);
    },
  };
}

const brokenStorage: LayoutStorage = {
  getItem: () => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  },
  setItem: () => {
    throw new DOMException('Quota exceeded.', 'QuotaExceededError');
  },
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('readWidgetOrder: missing, corrupt or broken storage falls back to the default', () => {
  it('no storage at all (SSR or blocked): default order', () => {
    expect(readWidgetOrder(null, USER)).toEqual(DEFAULT_WIDGET_ORDER);
  });

  it('storage that throws on read (broken localStorage): default order, no exception', () => {
    expect(() => readWidgetOrder(brokenStorage, USER)).not.toThrow();
    expect(readWidgetOrder(brokenStorage, USER)).toEqual(DEFAULT_WIDGET_ORDER);
  });

  it('no saved value for this user: default order', () => {
    expect(readWidgetOrder(memoryStorage(), USER)).toEqual(DEFAULT_WIDGET_ORDER);
  });

  it.each([
    ['not JSON', '{not json'],
    ['JSON null', 'null'],
    ['a bare array', '["feed","agents"]'],
    ['order is not an array', '{"v":1,"order":"feed"}'],
    ['order is an object', '{"v":1,"order":{"0":"feed"}}'],
    ['empty string', ''],
  ])('corrupt value (%s): default order', (_label, text) => {
    const store = memoryStorage({ [layoutStorageKey(USER)]: text });
    expect(readWidgetOrder(store, USER)).toEqual(DEFAULT_WIDGET_ORDER);
  });

  it('a saved order is restored', () => {
    const saved: WidgetId[] = ['feed', 'agents', 'card-abandon', 'card-avg', 'card-sla', 'card-waiting'];
    const store = memoryStorage({ [layoutStorageKey(USER)]: JSON.stringify({ v: 1, order: saved }) });
    expect(readWidgetOrder(store, USER)).toEqual(saved);
  });

  it('a saved value of another user is not used', () => {
    const other = ['feed', 'agents', 'card-abandon', 'card-avg', 'card-sla', 'card-waiting'];
    const store = memoryStorage({ [layoutStorageKey('someone-else')]: JSON.stringify({ v: 1, order: other }) });
    expect(readWidgetOrder(store, USER)).toEqual(DEFAULT_WIDGET_ORDER);
  });
});

describe('normalizeWidgetOrder: a saved list is always a complete, unique order', () => {
  it('drops unknown and duplicate ids', () => {
    expect(normalizeWidgetOrder({ order: ['feed', 'bogus', 'feed', 42, null, 'agents'] })).toEqual([
      'feed',
      'agents',
      'card-waiting',
      'card-sla',
      'card-avg',
      'card-abandon',
    ]);
  });

  it('appends widgets missing from the saved list in default order', () => {
    expect(normalizeWidgetOrder({ order: ['card-avg'] })).toEqual([
      'card-avg',
      'card-waiting',
      'card-sla',
      'card-abandon',
      'agents',
      'feed',
    ]);
  });
});

describe('writeWidgetOrder: saves per user and never throws', () => {
  it('round-trips through storage for the same user only', () => {
    const store = memoryStorage();
    const order: WidgetId[] = ['agents', 'feed', 'card-sla', 'card-waiting', 'card-avg', 'card-abandon'];
    expect(writeWidgetOrder(store, USER, order)).toBe(true);
    expect(readWidgetOrder(store, USER)).toEqual(order);
    expect(readWidgetOrder(store, 'other-user')).toEqual(DEFAULT_WIDGET_ORDER);
  });

  it('a refused write (quota, blocked storage) returns false instead of throwing', () => {
    expect(() => writeWidgetOrder(brokenStorage, USER, DEFAULT_WIDGET_ORDER)).not.toThrow();
    expect(writeWidgetOrder(brokenStorage, USER, DEFAULT_WIDGET_ORDER)).toBe(false);
  });

  it('no storage: returns false', () => {
    expect(writeWidgetOrder(null, USER, DEFAULT_WIDGET_ORDER)).toBe(false);
  });
});

describe('getBrowserStorage: a blocked localStorage getter gives null', () => {
  it('returns null when reading window.localStorage throws', () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
    });
    try {
      expect(getBrowserStorage()).toBeNull();
      expect(readWidgetOrder(getBrowserStorage(), USER)).toEqual(DEFAULT_WIDGET_ORDER);
    } finally {
      if (descriptor) Object.defineProperty(window, 'localStorage', descriptor);
      else delete (window as unknown as Record<string, unknown>).localStorage;
    }
  });

  it('returns the real localStorage when it works', () => {
    expect(getBrowserStorage()).toBe(window.localStorage);
  });
});

describe('moveWidget: the dragged widget takes the drop target place', () => {
  const base: WidgetId[] = ['card-waiting', 'card-sla', 'card-avg', 'card-abandon', 'agents', 'feed'];

  it('moves a widget forward and backward', () => {
    expect(moveWidget(base, 'card-waiting', 'card-avg')).toEqual([
      'card-sla',
      'card-avg',
      'card-waiting',
      'card-abandon',
      'agents',
      'feed',
    ]);
    expect(moveWidget(base, 'feed', 'card-sla')).toEqual(['card-waiting', 'feed', 'card-sla', 'card-avg', 'card-abandon', 'agents']);
  });

  it('same widget or unknown widget: unchanged copy', () => {
    expect(moveWidget(base, 'agents', 'agents')).toEqual(base);
    expect(moveWidget(base, 'agents', 'nope' as WidgetId)).toEqual(base);
    expect(moveWidget(base, 'agents', 'feed')).not.toBe(base);
  });
});
