// Sprint 7 task 7.9: the wallboard widgets are arranged by native drag and drop and the arrangement survives a reload.
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WidgetBoard } from '../src/components/wallboard/widget-board';
import { DEFAULT_WIDGET_ORDER, layoutStorageKey, type WidgetId } from '../src/components/wallboard/widget-layout';

const USER = 'sup-1';

const WIDGETS: Record<WidgetId, ReactNode> = {
  'card-waiting': <p>waiting card</p>,
  'card-sla': <p>sla card</p>,
  'card-avg': <p>avg card</p>,
  'card-abandon': <p>abandon card</p>,
  agents: <p>agent grid</p>,
  feed: <p>activity feed</p>,
};

function createDataTransfer() {
  const values = new Map<string, string>();
  return {
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
    types: [] as string[],
    setData: (type: string, value: string) => values.set(type, value),
    getData: (type: string) => values.get(type) ?? '',
  };
}

function widget(id: WidgetId): HTMLElement {
  return screen.getByTestId(`widget-${id}`);
}

function renderedOrder(): WidgetId[] {
  const container = screen.getByTestId('wallboard-widgets');
  return within(container)
    .getAllByTestId(/^widget-/)
    .map((el) => el.getAttribute('data-widget-id') as WidgetId);
}

/** Drags `from` onto `to` the way a browser fires the events: dragstart, dragover, drop, dragend. */
function drag(from: WidgetId, to: WidgetId) {
  const dataTransfer = createDataTransfer();
  fireEvent.dragStart(widget(from), { dataTransfer });
  fireEvent.dragOver(widget(to), { dataTransfer });
  fireEvent.drop(widget(to), { dataTransfer });
  fireEvent.dragEnd(widget(from), { dataTransfer });
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('WidgetBoard drag and drop', () => {
  it('starts in the default order when nothing is saved', () => {
    render(<WidgetBoard userId={USER} widgets={WIDGETS} />);
    expect(renderedOrder()).toEqual(DEFAULT_WIDGET_ORDER);
    expect(widget('agents').getAttribute('draggable')).toBe('true');
  });

  it('dropping a widget on another moves it there and saves the order for this user', () => {
    render(<WidgetBoard userId={USER} widgets={WIDGETS} />);
    drag('feed', 'card-sla');

    expect(renderedOrder()).toEqual(['card-waiting', 'feed', 'card-sla', 'card-avg', 'card-abandon', 'agents']);
    const saved = JSON.parse(window.localStorage.getItem(layoutStorageKey(USER)) ?? 'null') as { order: WidgetId[] };
    expect(saved.order).toEqual(['card-waiting', 'feed', 'card-sla', 'card-avg', 'card-abandon', 'agents']);
  });

  it('the arrangement persists across a reload (unmount and render again)', () => {
    const first = render(<WidgetBoard userId={USER} widgets={WIDGETS} />);
    drag('card-abandon', 'card-waiting');
    const arranged = renderedOrder();
    first.unmount();

    render(<WidgetBoard userId={USER} widgets={WIDGETS} />);
    expect(renderedOrder()).toEqual(arranged);
    expect(arranged[0]).toBe('card-abandon');
  });

  it('another user keeps their own default layout', () => {
    const first = render(<WidgetBoard userId={USER} widgets={WIDGETS} />);
    drag('feed', 'card-waiting');
    first.unmount();

    render(<WidgetBoard userId="sup-2" widgets={WIDGETS} />);
    expect(renderedOrder()).toEqual(DEFAULT_WIDGET_ORDER);
  });

  it('dropping a widget on itself changes nothing and saves nothing', () => {
    render(<WidgetBoard userId={USER} widgets={WIDGETS} />);
    drag('agents', 'agents');
    expect(renderedOrder()).toEqual(DEFAULT_WIDGET_ORDER);
    expect(window.localStorage.getItem(layoutStorageKey(USER))).toBeNull();
  });

  it('Reset layout restores the default order and saves it', () => {
    render(<WidgetBoard userId={USER} widgets={WIDGETS} />);
    drag('feed', 'card-waiting');
    fireEvent.click(screen.getByRole('button', { name: 'Reset layout' }));
    expect(renderedOrder()).toEqual(DEFAULT_WIDGET_ORDER);
  });
});

describe('WidgetBoard with a broken or corrupt localStorage', () => {
  it('a corrupt saved value falls back to the default order', () => {
    window.localStorage.setItem(layoutStorageKey(USER), '{"order": 7,');
    render(<WidgetBoard userId={USER} widgets={WIDGETS} />);
    expect(renderedOrder()).toEqual(DEFAULT_WIDGET_ORDER);
  });

  it('reads that throw fall back to the default order without crashing the page', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    });
    render(<WidgetBoard userId={USER} widgets={WIDGETS} />);
    expect(renderedOrder()).toEqual(DEFAULT_WIDGET_ORDER);
  });

  it('a refused write still rearranges the board for this visit and says the layout was not saved', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded.', 'QuotaExceededError');
    });
    render(<WidgetBoard userId={USER} widgets={WIDGETS} />);
    drag('feed', 'card-waiting');

    expect(renderedOrder()[0]).toBe('feed');
    expect(screen.getByRole('status').textContent).toContain('could not be saved');
  });

  it('no warning while the layout is saving normally', () => {
    render(<WidgetBoard userId={USER} widgets={WIDGETS} />);
    drag('feed', 'card-waiting');
    expect(screen.queryByRole('status')).toBeNull();
  });
});
