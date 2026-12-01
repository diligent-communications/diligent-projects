/**
 * The one React wrapper over the pinned grid (public/grid), in its plain mode: it makes no request and keeps nothing.
 * The host hands it rows, a node for each cell and a place to keep the layout.
 *
 * - Renders the skeleton the grid looks for: a toolbar host and a grid host.
 * - Keeps one container node for each row and column. React draws the cell into that node through a portal, and the
 *   grid is handed the same nodes every time, so a cell's state survives a redraw or a remake.
 * - Calls the grid's `render` only when the rows, their order, classes or values change.
 * - Remakes the grid when the screen crosses 600 px, with that width's own layout.
 * - Remembers the layout on this device only (src/grid/layout.ts). Reset layout is the grid's own control.
 * - If the grid script is missing or does not mount within five seconds, the rows are a plain read-only list with
 *   one alert and Reload.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { defaultView, layoutStore, type KeyValueStore, type LayoutMode, type NarrowShape, type SheetColumn } from './layout.ts';

export type { SheetColumn } from './layout.ts';

export type SheetRow = {
  key: string;
  className?: string;
  /** What the row sorts by, one value per column. Text, a number (cents for money) or null for missing. */
  values: Record<string, string | number | null>;
  /** What each cell shows. */
  cells: Record<string, ReactNode>;
  /** The row as one line of the plain list, when the grid could not start. */
  fallback: ReactNode;
};

type GridRow = { key: string; kind: 'row'; id: string; values: Record<string, string | number | null>; nodes: Record<string, HTMLElement[]>; className: string };

type GridInstance = {
  mount(before: Promise<unknown>): Promise<boolean>;
  render(rows: Record<string, GridRow[]>, state: { kind: 'loaded' | 'loaded-empty' }): Promise<boolean>;
  destroy(): void;
};

declare global {
  interface Window {
    DilliGrid?: { version: string; create(document: Document, options: Record<string, unknown>): GridInstance };
  }
}

/** How long the grid has to load and mount, in milliseconds. */
export const GRID_START_LIMIT = 5000;
const SECTION = 'rows';
const NARROW = '(max-width: 600px)';

function screenMode(): LayoutMode {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(NARROW).matches ? 'narrow' : 'wide';
}

function deviceStorage(): KeyValueStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The grid's script, once the deferred files have run; false when it has not appeared by the deadline. */
function gridScript(deadline: number): Promise<boolean> {
  return new Promise((resolve) => {
    const look = () => {
      if (typeof window.DilliGrid?.create === 'function') resolve(true);
      else if (Date.now() >= deadline) resolve(false);
      else window.setTimeout(look, 50);
    };
    look();
  });
}

function within<T>(promise: Promise<T>, limit: number): Promise<T | 'late'> {
  let timer = 0;
  const late = new Promise<'late'>((resolve) => {
    timer = window.setTimeout(() => resolve('late'), Math.max(0, limit));
  });
  return Promise.race([promise, late]).finally(() => window.clearTimeout(timer));
}

export function SheetGrid({ table, label, columns, narrow, rows, rowNoun, empty }: {
  /** The sheet's name: the grid's table and the key its layout is kept under. */
  table: string;
  label: string;
  columns: readonly SheetColumn[];
  narrow: NarrowShape;
  rows: readonly SheetRow[];
  rowNoun: string;
  empty: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<GridInstance | null>(null);
  const containers = useRef(new Map<string, HTMLElement>());
  const [mode, setMode] = useState<LayoutMode>(() => screenMode());
  const [state, setState] = useState<'starting' | 'ready' | 'failed'>('starting');

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const query = window.matchMedia(NARROW);
    const follow = () => setMode(screenMode());
    query.addEventListener('change', follow);
    return () => query.removeEventListener('change', follow);
  }, []);

  // One container per row and column, kept across redraws; those of rows that are gone are dropped.
  const container = (rowKey: string, columnKey: string) => {
    const id = `${rowKey}\u0000${columnKey}`;
    let node = containers.current.get(id);
    if (!node) {
      node = document.createElement('div');
      node.className = 'cell-slot';
      containers.current.set(id, node);
    }
    return node;
  };
  const live = new Set(rows.flatMap((row) => columns.map((column) => `${row.key}\u0000${column.key}`)));
  for (const id of containers.current.keys()) if (!live.has(id)) containers.current.delete(id);

  const shape = useMemo(() => JSON.stringify(columns.map((column) => [column.key, column.title, column.type, column.width, column.sortable ?? true])), [columns]);

  // Make the grid for this screen width; take it down when the width crosses 600 px, the columns change or the
  // screen closes.
  useEffect(() => {
    let ended = false;
    let made: GridInstance | null = null;
    const deadline = Date.now() + GRID_START_LIMIT;
    setState('starting');
    void (async () => {
      let mounted = false;
      try {
        if (await gridScript(deadline) && !ended && rootRef.current) {
          const room = rootRef.current.clientWidth || document.documentElement.clientWidth;
          made = window.DilliGrid!.create(document, {
            table,
            presentation: true,
            root: rootRef.current,
            sections: [{ name: SECTION, placeholder: empty }],
            columns: columns.map((column) => ({ key: column.key, title: column.title, type: column.type, width: column.width, ...(column.sortable === false ? { sortable: false } : {}) })),
            groups: [],
            defaultView: defaultView(mode, room, columns, narrow),
            savedLayout: layoutStore(deviceStorage(), table, mode, columns),
            rowNoun,
            maxHeight: 'none',
          });
          mounted = (await within(made.mount(Promise.resolve()), deadline - Date.now())) === true;
        }
      } catch {
        mounted = false;
      }
      if (ended) return;
      if (!mounted) {
        try {
          made?.destroy();
        } catch {
          // Nothing more to end.
        }
        made = null;
        setState('failed');
        return;
      }
      gridRef.current = made;
      setState('ready');
    })();
    return () => {
      ended = true;
      gridRef.current = null;
      try {
        made?.destroy();
      } catch {
        // Already ended.
      }
    };
    // `columns` and `narrow` are read through `shape`; a new array with the same columns does not remake the grid.
  }, [mode, table, shape, rowNoun, empty]);

  // Hand the grid its rows when the rows, their order, classes or values change. Values that only React draws
  // (a cell's own words) change through React alone.
  const signature = JSON.stringify(rows.map((row) => [row.key, row.className ?? '', row.values]));
  useEffect(() => {
    const grid = gridRef.current;
    if (state !== 'ready' || !grid) return;
    const gridRows: GridRow[] = rows.map((row) => ({
      key: row.key,
      kind: 'row',
      id: row.key,
      values: row.values,
      className: row.className ?? '',
      nodes: Object.fromEntries(columns.map((column) => [column.key, [container(row.key, column.key)]])),
    }));
    void within(grid.render({ [SECTION]: gridRows }, { kind: gridRows.length ? 'loaded' : 'loaded-empty' }), GRID_START_LIMIT).then((drawn) => {
      if (drawn !== true && gridRef.current === grid) {
        gridRef.current = null;
        try {
          grid.destroy();
        } catch {
          // Already ended.
        }
        setState('failed');
      }
    });
  }, [state, signature]);

  return (
    <div className="sheet-grid" ref={rootRef} data-sheet={table} data-sheet-state={state}>
      {state === 'failed' ? (
        <>
          <p className="sheet-alert" role="alert">
            The sheet could not load.
            <button type="button" className="button" onClick={() => window.location.reload()}>Reload</button>
          </p>
          <ul className="sheet-fallback" aria-label={label}>
            {rows.map((row) => <li key={row.key} className="sheet-fallback-row">{row.fallback}</li>)}
          </ul>
        </>
      ) : (
        <>
          <div className="sheet-tools" data-grid-toolbar="" />
          <div data-grid-host={SECTION} aria-label={label} />
          {typeof document === 'undefined' ? null : rows.flatMap((row) => columns.map((column) => createPortal(row.cells[column.key] ?? null, container(row.key, column.key), `${row.key}\u0000${column.key}`)))}
        </>
      )}
    </div>
  );
}
