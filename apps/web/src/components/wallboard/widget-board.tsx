'use client';

// Drag-and-drop arrangement of the wallboard widgets (Sprint 7, task 7.9). Native HTML5 drag and drop, no library.
// Drag a widget onto another to take its place. The order is saved per user in this browser (see widget-layout.ts).
import { useMemo, useState, useSyncExternalStore, type DragEvent, type ReactNode } from 'react';
import { RotateCcw } from 'lucide-react';
import { Button } from '../ui/button';
import { DEFAULT_WIDGET_ORDER, getBrowserStorage, moveWidget, readWidgetOrder, writeWidgetOrder, type WidgetId } from './widget-layout';

// Widgets that span two of the four desktop columns. Every other widget is one column.
const WIDE: ReadonlySet<WidgetId> = new Set<WidgetId>(['agents', 'feed']);

const subscribeNothing = () => () => undefined;

export function WidgetBoard({ userId, widgets }: { userId: string; widgets: Readonly<Record<WidgetId, ReactNode>> }) {
  const [dragging, setDragging] = useState<WidgetId | null>(null);
  const [dropTarget, setDropTarget] = useState<WidgetId | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  // The order this visit changed to, tagged with its user. Until the first drop the saved order is used.
  const [override, setOverride] = useState<{ userId: string; order: WidgetId[] } | null>(null);

  // False on the server and during hydration, true in the browser. The saved order is read only in the browser, so the
  // server markup and the first client render both use the default order and do not mismatch. A missing, corrupt or
  // blocked value keeps the default order.
  const inBrowser = useSyncExternalStore(
    subscribeNothing,
    () => true,
    () => false,
  );
  const saved = useMemo(() => (inBrowser ? readWidgetOrder(getBrowserStorage(), userId) : [...DEFAULT_WIDGET_ORDER]), [inBrowser, userId]);
  const order = override?.userId === userId ? override.order : saved;

  const commit = (next: WidgetId[]) => {
    setOverride({ userId, order: next });
    setSaveFailed(!writeWidgetOrder(getBrowserStorage(), userId, next));
  };

  const endDrag = () => {
    setDragging(null);
    setDropTarget(null);
  };

  const isDefault = order.every((id, index) => id === DEFAULT_WIDGET_ORDER[index]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <p>Drag a widget onto another to rearrange the dashboard. Your layout is saved in this browser.</p>
        <div className="flex items-center gap-3">
          {saveFailed && (
            <span role="status" className="text-destructive">
              Layout could not be saved in this browser.
            </span>
          )}
          <Button type="button" variant="outline" size="sm" disabled={isDefault} onClick={() => commit([...DEFAULT_WIDGET_ORDER])}>
            <RotateCcw className="size-3.5" aria-hidden="true" />
            Reset layout
          </Button>
        </div>
      </div>

      <div data-testid="wallboard-widgets" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {order.map((id) => {
          const isDropTarget = dropTarget === id && dragging !== null && dragging !== id;
          const isDragged = dragging === id;
          return (
            <div
              key={id}
              data-widget-id={id}
              data-testid={`widget-${id}`}
              draggable
              onDragStart={(event: DragEvent<HTMLDivElement>) => {
                event.dataTransfer.effectAllowed = 'move';
                // Firefox does not start a drag unless some data is set.
                event.dataTransfer.setData('text/plain', id);
                setDragging(id);
              }}
              onDragOver={(event: DragEvent<HTMLDivElement>) => {
                // Only our own widgets are drop targets; anything else (a file, text) keeps the browser default.
                if (dragging === null) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                if (dropTarget !== id) setDropTarget(id);
              }}
              onDrop={(event: DragEvent<HTMLDivElement>) => {
                if (dragging === null) return;
                event.preventDefault();
                const from = dragging;
                endDrag();
                if (from !== id) commit(moveWidget(order, from, id));
              }}
              onDragEnd={endDrag}
              className={[
                'min-w-0 cursor-grab rounded-2xl transition active:cursor-grabbing',
                WIDE.has(id) ? 'sm:col-span-2 lg:col-span-2' : '',
                isDragged ? 'opacity-50' : '',
                isDropTarget ? 'ring-2 ring-primary/60' : '',
              ].join(' ')}
            >
              {widgets[id]}
            </div>
          );
        })}
      </div>
    </div>
  );
}
