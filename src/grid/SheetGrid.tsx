/**
 * The one React wrapper over the pinned grid (public/grid), in its plain mode: it makes no request and keeps nothing.
 * The host hands it rows, a node for each cell and a place to keep the layout.
 *
 * - Renders the skeleton the grid looks for: a toolbar host and a grid host.
 * - Keeps one container node for each row and column. React draws the cell into that node through a portal, and the
 *   grid is handed the same nodes every time, so a cell's state survives a redraw or a remake.
 * - Calls the grid's `render` only when the rows, their order or classes change, or a value a column sorts by. A
 *   changed value in a column that does not sort redraws through React alone, so the cell nodes never move while
 *   someone types. After a redraw that does happen, focus and the caret go back where they were.
 * - Gives the cells inside it the one keyboard model (keys.ts, cells.tsx): Enter, Tab and the arrows save and move
 *   to the next cell you can change.
 * - Tells the host which row has focus, and when focus leaves both the sheet and the helper pane.
 * - Remakes the grid when the screen crosses 600 px. Keeps the mounted grid and cells in place during panel resize.
 * - Keeps unsaved layouts for this visit. The grid owns Reset layout; the host owns Save view.
 * - If the grid script is missing or does not mount within five seconds, the rows are a plain read-only list with
 *   one alert and Reload.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { rowEndColumn, SheetKeysContext, type SheetKeys } from './cells.tsx';
import { moveTarget, type CellAt, type CellMove } from './keys.ts';
import { automaticWidth, createLayoutVisit, defaultView, deviceStorage, type LayoutMode, type NarrowShape, type SheetColumn } from './layout.ts';
import { SheetBar } from './SheetBar.tsx';
import { sheetTextWidths, watchSheetPresentation } from './sheet-presentation.ts';
import { watchMoneyEdges } from './sheet-overlay.ts';
import { holdSheetFocus } from './sheet-focus.ts';
import { removeStatusItem, setStatusItem } from '../shell/status.ts';

export type { SheetColumn } from './layout.ts';

export const SheetJobContext = createContext<string | null>(null);
const layoutVisit = createLayoutVisit(deviceStorage);

function watchViewControl(root: HTMLElement, view: ReturnType<typeof layoutVisit>, statusKey: string) {
  const host = root.querySelector('[data-grid-toolbar]')!;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'dg-mini';
  button.textContent = 'Save view';
  const place = () => {
    const toolbar = host.querySelector('.dg-toolbar');
    if (!toolbar || !view.changed()) {
      button.remove();
      return;
    }
    if (button.parentElement !== toolbar) {
      const reset = toolbar.querySelector('[data-grid-reset-layout]');
      if (reset) reset.after(button);
      else toolbar.append(button);
    }
  };
  button.addEventListener('click', () => {
    const saved = view.saveView();
    setStatusItem({
      key: statusKey,
      name: saved ? 'View' : 'This view',
      short: saved ? 'saved' : 'could not be saved on this device',
      detail: saved ? 'View saved' : 'This view could not be saved on this device',
      state: saved ? 'saved' : 'failed',
      tone: saved ? 'ok' : 'attention',
    });
    if (saved && document.activeElement === button) {
      host.querySelector<HTMLElement>('[data-grid-reset-layout], summary')?.focus();
    }
    place();
  });
  const observer = new MutationObserver(place);
  observer.observe(host, { childList: true, subtree: true });
  place();
  return () => {
    observer.disconnect();
    button.remove();
  };
}

export type SheetRow = {
  key: string;
  className?: string;
  /** What the row sorts by, one value per column. Text, a number (cents for money) or null for missing. */
  values: Record<string, string | number | null>;
  /** What each cell shows. */
  cells: Record<string, ReactNode>;
  /** The row as one line of the plain list, when the grid could not start. */
  fallback: ReactNode;
  /** The columns whose cell in this row you can change: where Enter, Tab and the arrows may go. */
  editable?: readonly string[];
  /** The cell containing this row's optional RowEndButton. Tab visits it after all editable cells. */
  rowEnd?: string;
};

export function sheetMoveTarget(
  rows: readonly Pick<SheetRow, 'key' | 'editable' | 'rowEnd'>[],
  columns: readonly string[],
  hasControl: (row: string, column: string) => boolean,
  from: CellAt,
  move: CellMove,
) {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const tab = move === 'next' || move === 'prev';
  return moveTarget(rows.map((row) => row.key), tab ? [...columns, rowEndColumn] : columns,
    (key, column) => {
      const row = byKey.get(key);
      return Boolean((column === rowEndColumn ? row?.rowEnd : row?.editable?.includes(column)) && hasControl(key, column));
    }, from, move);
}

type GridRow = { key: string; kind: 'row'; id: string; values: Record<string, string | number | null>; nodes: Record<string, HTMLElement[]>; className: string };

type GridInstance = {
  mount(before: Promise<unknown>): Promise<boolean>;
  render(rows: Record<string, GridRow[]>, state: { kind: 'loaded' | 'loaded-empty' }): Promise<boolean>;
  destroy(): void;
};

type GridTable = {
  getColumns(): {
    getField(): string;
    getWidth(): number;
    isVisible(): boolean;
    setWidth(width: number): void;
    show(): void;
    hide(): void;
  }[];
  on(event: 'columnResized', callback: () => void): void;
  off(event: 'columnResized', callback: () => void): void;
};

declare global {
  interface Window {
    DilliGrid?: { version: string; create(document: Document, options: Record<string, unknown>): GridInstance };
    Tabulator?: { findTable(element: HTMLElement): GridTable[] | false };
  }
}

function followSheetWidth(
  root: HTMLElement, view: ReturnType<typeof layoutVisit>, textWidths: () => ReadonlyMap<string, number>, columns: readonly SheetColumn[],
) {
  const element = root.querySelector<HTMLElement>('.tabulator');
  const holder = element?.querySelector<HTMLElement>('.tabulator-tableholder');
  const header = element?.querySelector('.tabulator-header');
  const tables = element && window.Tabulator?.findTable(element);
  const table = tables && tables[0];
  if (!holder || !header || !table) return;
  const frame = root.closest<HTMLElement>('.app-shell');
  const moneyFields = new Set(columns.filter((column) => column.type === 'cents' && column.fitText).map(({ key }) => `_b_${key}`));
  const edges = moneyFields.size ? watchMoneyEdges(holder, header, frame, moneyFields) : undefined;

  const measure = () => {
    if (!holder.clientWidth) return;
    const beside = frame?.dataset.helper === 'open' && frame.dataset.helperPlacement === 'beside';
    const { widths, visibility } = view.autoSizing(holder.clientWidth, window.innerWidth, textWidths(), beside);
    for (const column of table.getColumns()) {
      const key = column.getField().slice('_b_'.length);
      const visible = visibility.get(key);
      if (visible !== undefined && visible !== column.isVisible()) {
        if (visible) column.show();
        else column.hide();
      }
      const width = widths.get(key);
      if (width !== undefined && column.isVisible() && width !== column.getWidth()) column.setWidth(width);
    }
    if (visibility.size) root.dataset.fitHidden = [...visibility].filter(([, visible]) => !visible).map(([key]) => key).join(' ');
    edges?.measure();
  };
  // Reset layout and the column menu can replace the grid's columns. Observe the
  // header to reapply sizing to those columns as well as to the initial ones.
  const headerChanges = new MutationObserver(measure);
  headerChanges.observe(header, { childList: true, subtree: true });
  const widthChanges = new ResizeObserver(measure);
  widthChanges.observe(holder);
  const placement = new MutationObserver(measure);
  if (frame && (edges || columns.some((column) => column.coveredByHelper))) {
    placement.observe(frame, { attributes: true, attributeFilter: ['data-helper', 'data-helper-placement', 'style'] });
  }
  table.on('columnResized', measure);
  window.addEventListener('resize', measure);
  measure();
  const stop = () => {
    window.removeEventListener('resize', measure);
    table.off('columnResized', measure);
    widthChanges.disconnect();
    headerChanges.disconnect();
    placement.disconnect();
    edges?.stop();
    delete root.dataset.fitHidden;
  };
  return { measure, stop };
}

/** How long the grid has to load and mount, in milliseconds. */
export const GRID_START_LIMIT = 5000;
const SECTION = 'rows';
const NARROW = '(max-width: 600px)';

/** Whether the screen is 600 px wide or less, where a sheet is two columns and the helper pane rises from the foot. */
export function useNarrowScreen() {
  const [mode, setMode] = useState<LayoutMode>(() => screenMode());
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const query = window.matchMedia(NARROW);
    const follow = () => setMode(screenMode());
    query.addEventListener('change', follow);
    return () => query.removeEventListener('change', follow);
  }, []);
  return mode === 'narrow';
}

/**
 * The redraw signature: row keys, order and classes, and only the values of columns that sort. Values that only
 * React draws are left out, so typing a quantity never makes the grid move the cell nodes.
 */
export function redrawSignature(rows: readonly Pick<SheetRow, 'key' | 'className' | 'values'>[], columns: readonly SheetColumn[]): string {
  const sorted = columns.filter((column) => column.sortable !== false).map((column) => column.key);
  return JSON.stringify(rows.map((row) => [row.key, row.className ?? '', sorted.map((key) => row.values[key] ?? null)]));
}

function screenMode(): LayoutMode {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(NARROW).matches ? 'narrow' : 'wide';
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

const phoneRowSheets = new Set(['jobs', 'invoices', 'customers', 'schedule', 'draws']);

export function phoneRowAction(target: Element, sheet: HTMLElement): HTMLElement | null {
  if (target.closest('a, button, input, select, textarea, label, summary, [contenteditable], [role="button"], [role="switch"], [role="menu"], [data-cell-input]')) return null;
  const row = target.closest('.tabulator-row');
  if (row?.closest('.sheet-grid') !== sheet) return null;
  return row.querySelector<HTMLElement>('.cell-main > :is(a.row-title, button.row-open)');
}

export function SheetGrid({ table, view, label, columns, narrow, rows, rowNoun, empty, toolbarActions, onFocusRow, onRowsRendered, onEscape, onPressHeading }: {
  table: string;
  /** The view's name, independent of the pinned grid's table. */
  view?: string;
  label: string;
  columns: readonly SheetColumn[];
  /** Pointer presses on a column heading, using its declared key. */
  onPressHeading?: (columnKey: string) => void;
  narrow: NarrowShape;
  rows: readonly SheetRow[];
  rowNoun: string;
  empty: string;
  /** Screen actions before the column and view controls in the same bar. */
  toolbarActions?: ReactNode;
  /** The row that has focus, or null once focus or a pointer goes outside both the sheet and the helper pane. */
  onFocusRow?: (row: string | null) => void;
  /** A replacement row set is mounted and ready to receive focus. */
  onRowsRendered?: () => void;
  /** Escape in a cell with nothing to put back. */
  onEscape?: (row: string) => void;
}) {
  const jobId = useContext(SheetJobContext);
  const viewName = view ?? (jobId ? `${table}:${jobId}` : table);
  const statusKey = `sheet-view:${viewName}`;
  useEffect(() => () => removeStatusItem(statusKey), [statusKey]);
  const rootRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<GridInstance | null>(null);
  const containers = useRef(new Map<string, HTMLElement>());
  const mode: LayoutMode = useNarrowScreen() ? 'narrow' : 'wide';
  const [state, setState] = useState<'starting' | 'ready' | 'failed'>('starting');
  // One more each time a grid is made. A remake can go from ready to ready in one update, so the rows are handed to
  // the new grid by this, not by the state alone.
  const [made, setMade] = useState(0);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const columnsRef = useRef(columns);
  columnsRef.current = columns;
  // Up while the wrapper redraws or remakes the grid: a box blurred by that is not the person leaving it, so it saves
  // nothing (cells.tsx). Down once the rows are drawn again and focus is back.
  const redrawing = useRef(false);
  const heldFocus = useRef<ReturnType<typeof holdSheetFocus> | null>(null);
  const renderCount = useRef(0);
  useEffect(() => () => heldFocus.current?.cancel(), []);
  const hooks = useRef({ onFocusRow, onRowsRendered, onEscape });
  hooks.current = { onFocusRow, onRowsRendered, onEscape };

  // One container per row and column, kept across redraws; those of rows that are gone are dropped.
  const container = (rowKey: string, columnKey: string) => {
    const id = `${rowKey}\u0000${columnKey}`;
    let node = containers.current.get(id);
    if (!node) {
      node = document.createElement('div');
      node.className = 'cell-slot';
      node.dataset.row = rowKey;
      node.dataset.column = columnKey;
      containers.current.set(id, node);
    }
    return node;
  };
  const live = new Set(rows.flatMap((row) => columns.map((column) => `${row.key}\u0000${column.key}`)));
  for (const id of containers.current.keys()) if (!live.has(id)) containers.current.delete(id);

  // The keyboard model for the cells drawn here: the target is the next cell you can change whose box is on screen
  // (a column hidden by the layout, or by a phone's two columns, has none).
  const keys = useMemo<SheetKeys>(() => {
    return {
      statusKey: table,
      move(row, column, move) {
        const current = rowsRef.current;
        const getControl = (key: string, field: string) => {
          const end = field === rowEndColumn;
          const host = end ? current.find((one) => one.key === key)?.rowEnd : field;
          const node = containers.current.get(`${key}\u0000${host}`);
          const control = node?.querySelector<HTMLInputElement | HTMLButtonElement>(end ? '[data-sheet-row-end]' : '[data-cell-input]');
          return control?.isConnected && !control.disabled ? control : null;
        };
        const target = sheetMoveTarget(
          current,
          columnsRef.current.map((one) => one.key),
          (key, field) => getControl(key, field) !== null,
          { row, column },
          move,
        );
        const control = target ? getControl(target.row, target.column) : null;
        if (!control) return false;
        control.focus();
        if (control instanceof HTMLInputElement) control.select();
        return true;
      },
      idleEscape(row) {
        hooks.current.onEscape?.(row);
      },
      redrawing() {
        return redrawing.current;
      },
    };
  }, [table]);

  // The focused row stays in the helper while the sheet, helper or panel controls have focus.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    const rowOf = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return null;
      const cell = target.closest('.cell-slot') ?? target.closest('.tabulator-cell')?.querySelector('.cell-slot');
      return cell instanceof HTMLElement ? cell.dataset.row ?? null : null;
    };
    const outside = (target: EventTarget | null) => target instanceof Node && !root.contains(target)
      && !(target instanceof Element && target.closest('.helper-pane, .sidebar-toggle, .shell-resize-handle'));
    const onFocusIn = (event: FocusEvent) => {
      const row = rowOf(event.target);
      if (row) hooks.current.onFocusRow?.(row);
    };
    // A press outside closes the pane only once the pointer is up and its click has run: closing it on the press
    // would widen the page under the pointer and move the button being pressed.
    let pressing = false;
    const onLeave = (event: Event) => {
      if (!outside(event.target)) return;
      if (event.type === 'focusin') {
        if (!pressing) hooks.current.onFocusRow?.(null);
        return;
      }
      pressing = true;
      const release = () => {
        window.removeEventListener('pointerup', release, true);
        window.removeEventListener('pointercancel', release, true);
        window.setTimeout(() => {
          pressing = false;
          const now = document.activeElement;
          if (!now || outside(now)) hooks.current.onFocusRow?.(null);
        }, 0);
      };
      window.addEventListener('pointerup', release, true);
      window.addEventListener('pointercancel', release, true);
    };
    // The grid redraws rows on its own too (a width change, such as the helper pane opening beside it), and moving a
    // focused box drops its focus. A cell's box that loses focus to nothing, not to a click, gets it back with its caret.
    let pointedAt = 0;
    const onPointer = () => {
      pointedAt = Date.now();
    };
    const onFocusOut = (event: FocusEvent) => {
      const lost = event.target;
      if (redrawing.current || event.relatedTarget || !(lost instanceof HTMLInputElement) || !lost.matches('[data-cell-input]') || Date.now() - pointedAt < 500) return;
      heldFocus.current?.cancel();
      const focus = holdSheetFocus(root, lost);
      heldFocus.current = focus;
      window.requestAnimationFrame(() => {
        if (heldFocus.current !== focus || redrawing.current) return;
        heldFocus.current = null;
        focus.restore();
      });
    };
    root.addEventListener('focusin', onFocusIn);
    root.addEventListener('focusout', onFocusOut);
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('focusin', onLeave);
    document.addEventListener('pointerdown', onLeave);
    return () => {
      root.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('pointerdown', onPointer, true);
      root.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusin', onLeave);
      document.removeEventListener('pointerdown', onLeave);
    };
  }, [state]);

  const sizing = useRef({ declared: columns, narrow });
  sizing.current = { declared: columns, narrow };
  const remeasure = useRef<(() => void) | undefined>(undefined);
  const textWidths = useRef<ReadonlyMap<string, number>>(new Map());
  const protectMoney = columns.some((column) => column.type === 'cents' && column.fitText);
  const shape = JSON.stringify([narrow.main, narrow.side, narrow.sideWidth, columns.map((column) => [
    column.key, column.title, column.type, column.width, column.sortable, column.pin, column.hidden, column.grow, column.subtitle, column.className,
    column.minWidth, column.maxWidth, column.shrink, column.fitText, column.drop, column.coveredByHelper,
  ])]);
  const hasBands = rows.some((row) => /(?:^|\s)row-band-(?:category|sub)(?:\s|$)/.test(row.className ?? ''));

  useEffect(() => {
    const root = rootRef.current;
    if (root && (hasBands || columns.some((column) => column.subtitle || column.className))) {
      return watchSheetPresentation(root, columns);
    }
  }, [columns, hasBands]);

  // Make the grid for this screen width; take it down when the width crosses 600 px, the columns change or the
  // screen closes.
  useEffect(() => {
    let ended = false;
    let made: GridInstance | null = null;
    let stopViewControl: (() => void) | undefined;
    let stopSizing: (() => void) | undefined;
    const deadline = Date.now() + GRID_START_LIMIT;
    setState('starting');
    void (async () => {
      let mounted = false;
      try {
        if (await gridScript(deadline) && !ended && rootRef.current) {
          const width = rootRef.current.clientWidth || document.documentElement.clientWidth;
          const config = sizing.current;
          const defaults = defaultView(mode, width, config.declared, config.narrow);
          const visit = layoutVisit(viewName, mode, config.declared, width, config.narrow);
          made = window.DilliGrid!.create(document, {
            table,
            presentation: true,
            root: rootRef.current,
            sections: [{ name: SECTION, placeholder: empty }],
            // The grid floors a column at 80 px unless it is told otherwise; a narrower column keeps its own width.
            columns: config.declared.map((column) => ({
              key: column.key, title: column.title, type: column.type, width: column.width,
              minWidth: (mode === 'wide' ? column.minWidth : undefined)
                ?? Math.min(80, mode === 'narrow' && column.key === config.narrow.side ? config.narrow.sideWidth : column.width),
              ...(column.sortable === false ? { sortable: false } : {}),
            })),
            // The pinned grid disables the visibility control for its tree column, even in this flat mode.
            treeColumn: config.declared.find((column) => !column.hidden)?.key ?? '\u0000',
            groups: [],
            defaultView: defaults,
            savedLayout: visit,
            rowNoun,
            maxHeight: 'none',
          });
          mounted = (await within(made.mount(Promise.resolve()), deadline - Date.now())) === true;
          if (mounted && !ended && mode === 'wide') {
            const root = rootRef.current;
            stopViewControl = watchViewControl(root, visit, statusKey);
            if (typeof ResizeObserver !== 'undefined' && config.declared.some((column) => automaticWidth(column) || column.minWidth !== undefined)) {
              // The pinned wrapper can finish mounting before Tabulator builds its table.
              let follower: ReturnType<typeof followSheetWidth>;
              const start = () => {
                follower = followSheetWidth(root, visit, () => textWidths.current, config.declared);
                if (follower) {
                  remeasure.current = follower.measure;
                  pendingTable.disconnect();
                }
              };
              const pendingTable = new MutationObserver(start);
              pendingTable.observe(root, { childList: true, subtree: true });
              start();
              stopSizing = () => {
                pendingTable.disconnect();
                follower?.stop();
                remeasure.current = undefined;
                textWidths.current = new Map();
              };
            }
          }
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
        redrawing.current = false;
        heldFocus.current?.cancel();
        heldFocus.current = null;
        setState('failed');
        return;
      }
      gridRef.current = made;
      setMade((count) => count + 1);
      setState('ready');
    })();
    return () => {
      ended = true;
      stopSizing?.();
      stopViewControl?.();
      gridRef.current = null;
      // A remake (the 600 px crossing) takes every box out of the page; the next draw puts them back, with focus.
      redrawing.current = true;
      const active = document.activeElement;
      const root = rootRef.current;
      if (!heldFocus.current?.box && active instanceof HTMLElement && root?.contains(active)) {
        heldFocus.current = holdSheetFocus(root, active);
      }
      try {
        made?.destroy();
      } catch {
        // Already ended.
      }
    };
    // `columns` and `narrow` are read through `shape`; an equivalent array does not remake the grid.
  }, [mode, table, viewName, statusKey, shape, rowNoun, empty]);

  // Hand the grid its rows when the rows, their order or classes change, or a value a column sorts by. Everything
  // else a cell shows changes through React alone.
  const signature = redrawSignature(rows, columns);
  useEffect(() => {
    const grid = gridRef.current;
    if (state !== 'ready' || !grid) return;
    // React can commit a cell edit during a native click. Give the grid's
    // delegated event handlers time to finish before replacing their rows.
    const frame = window.requestAnimationFrame(() => {
      if (gridRef.current === grid) renderRows();
    });
    return () => window.cancelAnimationFrame(frame);

    function renderRows() {
      if (!grid) return;
      const content = rootRef.current?.closest('.app-content');
      const page = content && getComputedStyle(content).overflowY === 'auto'
        ? content
        : rootRef.current?.closest('.app-shell') ?? document.scrollingElement;
      const scrollTop = page?.scrollTop;
      // A redraw puts the cell nodes into new places, which drops focus. Put it, and the caret, back afterwards.
      const active = document.activeElement;
      const root = rootRef.current;
      if (!heldFocus.current?.box && active instanceof HTMLElement && root?.contains(active)) {
        heldFocus.current = holdSheetFocus(root, active);
      }
      const drawing = ++renderCount.current;
      redrawing.current = true;
      const gridRows: GridRow[] = rows.map((row) => ({
        key: row.key,
        kind: 'row',
        id: row.key,
        values: row.values,
        className: row.className ?? '',
        nodes: Object.fromEntries(columns.map((column) => [column.key, [container(row.key, column.key)]])),
      }));
      const finish = (drawn: boolean | 'late') => {
        if (gridRef.current !== grid || drawing !== renderCount.current) return;
        const focus = heldFocus.current;
        heldFocus.current = null;
        if (page && scrollTop !== undefined && page.scrollTop !== scrollTop) page.scrollTop = scrollTop;
        if (drawn === true) focus?.restore();
        else focus?.cancel();
        if (drawn === true && root && mode === 'wide' && columns.some((column) => column.fitText)) {
          textWidths.current = sheetTextWidths(root, columns, rows);
          remeasure.current?.();
        }
        redrawing.current = false;
        if (drawn === true) hooks.current.onRowsRendered?.();
        if (drawn !== true) {
          gridRef.current = null;
          try {
            grid.destroy();
          } catch {
            // Already ended.
          }
          setState('failed');
        }
      };
      void within(grid.render({ [SECTION]: gridRows }, { kind: gridRows.length ? 'loaded' : 'loaded-empty' }), GRID_START_LIMIT)
        .then(finish, () => finish(false));
    }
  }, [state, signature, made]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || !protectMoney || state !== 'ready' || mode !== 'wide') return;
    const frame = requestAnimationFrame(() => {
      textWidths.current = sheetTextWidths(root, columns, rows);
      remeasure.current?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [columns, mode, protectMoney, rows, state]);

  const gridTools = state === 'failed' ? null : <div className="sheet-tools" data-grid-toolbar="" />;
  return (
    <div className="sheet-grid" ref={rootRef} data-sheet={table} data-sheet-state={state} onClick={(event) => {
      if (event.defaultPrevented || event.detail === 0 || !(event.target instanceof Element)) return;
      const heading = event.target.closest('.tabulator-col-content')?.closest('.tabulator-col[tabulator-field]');
      const field = heading?.getAttribute('tabulator-field');
      if (field?.startsWith('_b_')) onPressHeading?.(field.slice(3));
      if (mode === 'narrow' && phoneRowSheets.has(table)) phoneRowAction(event.target, event.currentTarget)?.click();
    }}>
      {toolbarActions ? <SheetBar>{toolbarActions}{gridTools}</SheetBar> : gridTools}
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
          <div data-grid-host={SECTION} aria-label={label} />
          <SheetKeysContext.Provider value={keys}>
            {typeof document === 'undefined' ? null : rows.flatMap((row) => columns.map((column) => createPortal(row.cells[column.key] ?? null, container(row.key, column.key), `${row.key}\u0000${column.key}`)))}
          </SheetKeysContext.Provider>
        </>
      )}
    </div>
  );
}
