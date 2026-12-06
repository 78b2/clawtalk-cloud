// Wallboard widget order (Sprint 7, task 7.9). Pure helpers, so the storage rules are unit tested without a DOM.
// The order is saved per user in the browser's localStorage. Server-side saving is a follow-up (vault note 27).
// Every storage access is wrapped: a blocked, full or corrupt store falls back to the default order and never throws.

export const WIDGET_IDS = ['card-waiting', 'card-sla', 'card-avg', 'card-abandon', 'agents', 'feed'] as const;

export type WidgetId = (typeof WIDGET_IDS)[number];

export const DEFAULT_WIDGET_ORDER: readonly WidgetId[] = WIDGET_IDS;

/** Subset of the DOM Storage API the helpers need (lets tests pass a fake or a broken store). */
export type LayoutStorage = Pick<Storage, 'getItem' | 'setItem'>;

const STORAGE_VERSION = 1;
const STORAGE_PREFIX = 'azidtalk.wallboard.layout.v1';

export function layoutStorageKey(userId: string): string {
  return `${STORAGE_PREFIX}:${userId}`;
}

export function isWidgetId(value: unknown): value is WidgetId {
  return typeof value === 'string' && (WIDGET_IDS as readonly string[]).includes(value);
}

/**
 * Completes a list of widget ids: unknown and duplicate ids are dropped, and widgets missing from the list (for example
 * a widget added in a later release) are appended in default order.
 */
function completeOrder(list: readonly unknown[]): WidgetId[] {
  const seen = new Set<WidgetId>();
  const order: WidgetId[] = [];
  for (const id of list) {
    if (isWidgetId(id) && !seen.has(id)) {
      seen.add(id);
      order.push(id);
    }
  }
  for (const id of DEFAULT_WIDGET_ORDER) {
    if (!seen.has(id)) order.push(id);
  }
  return order;
}

/**
 * Turns a stored value (`{ v, order }`) into a complete widget order. Anything that is not an object with an `order`
 * array gives the default order.
 */
export function normalizeWidgetOrder(raw: unknown): WidgetId[] {
  const list = raw !== null && typeof raw === 'object' ? (raw as { order?: unknown }).order : undefined;
  if (!Array.isArray(list)) return [...DEFAULT_WIDGET_ORDER];
  return completeOrder(list);
}

/** Reads the saved order for a user. A null store, a missing value, bad JSON or a thrown error gives the default. */
export function readWidgetOrder(storage: LayoutStorage | null, userId: string): WidgetId[] {
  if (!storage) return [...DEFAULT_WIDGET_ORDER];
  try {
    const text = storage.getItem(layoutStorageKey(userId));
    if (text === null) return [...DEFAULT_WIDGET_ORDER];
    return normalizeWidgetOrder(JSON.parse(text));
  } catch {
    return [...DEFAULT_WIDGET_ORDER];
  }
}

/** Saves the order for a user. Returns false (and never throws) when the store refuses the write. */
export function writeWidgetOrder(storage: LayoutStorage | null, userId: string, order: readonly WidgetId[]): boolean {
  if (!storage) return false;
  try {
    storage.setItem(layoutStorageKey(userId), JSON.stringify({ v: STORAGE_VERSION, order: completeOrder(order) }));
    return true;
  } catch {
    return false;
  }
}

/** The browser's localStorage, or null when it is unavailable (SSR, or the browser blocks storage and the getter throws). */
export function getBrowserStorage(): LayoutStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** Moves `from` to the position of `to` (the dragged widget takes the drop target's place). Pure: returns a new array. */
export function moveWidget(order: readonly WidgetId[], from: WidgetId, to: WidgetId): WidgetId[] {
  const next = [...order];
  const fromIndex = next.indexOf(from);
  const toIndex = next.indexOf(to);
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return next;
  next.splice(fromIndex, 1);
  next.splice(toIndex, 0, from);
  return next;
}
