/**
 * A sheet's layout on this device: which columns, their order, widths and pins, and the sort. One layout for a wide
 * screen and one for a narrow one, kept in this browser's storage only. It is device memory, not a job record.
 * Pure helpers, so they are tested without a browser.
 */

export type SheetColumnType = 'text' | 'cents' | 'number' | 'date' | 'action';

export type SheetColumn = {
  key: string;
  title: string;
  subtitle?: string;
  className?: string;
  type: SheetColumnType;
  width: number;
  hidden?: boolean;
  sortable?: boolean;
  pin?: 'left' | 'right';
  /** Takes a share of the room the columns leave, so its words are not cut on a wide window or with the pane closed. */
  grow?: boolean;
};

/** The grid's own border, left and right, inside the sheet's room. */
const GRID_EDGES = 2;
/** Spare room is shared out in steps of this many pixels, so a small change of width does not remake the grid. */
const GROW_STEP = 16;

/**
 * The wide columns for the room the sheet has: each growing column gets an equal share of what the declared widths
 * leave, never less than its own width. With no room to spare (1280 px with the pane open) they are as declared.
 */
export function grownColumns(columns: readonly SheetColumn[], room: number): readonly SheetColumn[] {
  const growing = columns.filter((column) => column.grow);
  if (growing.length === 0) return columns;
  const used = columns.reduce((sum, column) => sum + column.width, 0) + GRID_EDGES;
  const share = Math.floor(Math.max(0, Math.floor(room) - used) / growing.length / GROW_STEP) * GROW_STEP;
  if (share === 0) return columns;
  return columns.map((column) => (column.grow ? { ...column, width: column.width + share } : column));
}

/** From this window width the helper pane opens beside the sheet; below it, it opens over the sheet (ui.css). */
export const PANE_BESIDE_FROM = 1200;
/** Room kept free for a page scroll bar that may come or go. */
const SCROLL_BAR_ROOM = 16;

/** The helper pane's width beside the sheet, as ui.css sets it: 288 px, 320 px from 1440 px. */
export function helperWidthFor(windowWidth: number): number {
  return windowWidth >= 1440 ? 320 : 288;
}

/**
 * The room a growing column may share: the sheet's width as it is with the helper pane beside it, whether the pane is
 * open or not. Opening or closing the pane therefore never changes a column's width, so it never remakes the grid or
 * moves the sheet under a press. Below 1200 px the pane opens over the sheet and takes nothing from it.
 */
export function roomForGrowth(sheetWidth: number, windowWidth: number, paneOpen: boolean, helperWidth = helperWidthFor(windowWidth)): number {
  const pane = windowWidth >= PANE_BESIDE_FROM && !paneOpen ? helperWidth : 0;
  return Math.max(0, Math.floor(sheetWidth) - pane - SCROLL_BAR_ROOM);
}

/**
 * A layout as it is kept, without a growing column's width when that width is only the share of spare room it had
 * when the layout was saved. The person's own width for it (one they resized to) is kept.
 */
export function withoutGrownWidths(layout: KeptLayout, declared: readonly SheetColumn[], grown: readonly SheetColumn[]): KeptLayout {
  const declaredWidth = new Map(declared.map((column) => [column.key, column.width]));
  const grownWidth = new Map(grown.filter((column) => column.grow).map((column) => [column.key, column.width]));
  return {
    ...layout,
    columns: layout.columns.map((column) => {
      const share = grownWidth.get(column.key);
      if (share === undefined || share === declaredWidth.get(column.key) || column.width !== share) return column;
      const { width: _grown, ...rest } = column;
      return rest;
    }),
  };
}

export type LayoutMode = 'wide' | 'narrow';

/** The two columns of a phone's two-line rows: the main cell, and the one value on the right. */
export type NarrowShape = { main: string; side: string; sideWidth: number };

export type KeptColumn = { key: string; width?: number; hidden?: true; pin?: 'left' | 'right' };
export type KeptLayout = { columns: KeptColumn[]; sort: { key: string; dir: 'asc' | 'desc' }[]; group: ''; filters: [] };

/** The layout a sheet opens with. Wide: every column at its width. Narrow: the main cell and the side value. */
export function defaultView(mode: LayoutMode, room: number, columns: readonly SheetColumn[], narrow: NarrowShape) {
  if (mode === 'narrow') {
    const phoneColumns: KeptColumn[] = [
      { key: narrow.main, width: Math.max(160, Math.floor(room) - narrow.sideWidth - 2) },
      { key: narrow.side, width: narrow.sideWidth },
    ];
    for (const column of phoneColumns) {
      if (columns.find((declared) => declared.key === column.key)?.hidden) column.hidden = true;
    }
    return { columns: phoneColumns, sort: [], group: '' };
  }
  return { columns: columns.map(({ key, width, pin, hidden }) => ({ key, width, ...(pin ? { pin } : {}), ...(hidden ? { hidden } : {}) })), sort: [], group: '' };
}

/**
 * What is kept of a layout: only this sheet's own column keys, whole widths from 40 to 1200 px, hidden flags, pins and
 * one sort on a sortable column. Anything else is left out. Null when there is nothing to keep.
 */
export function keptLayout(layout: unknown, columns: readonly SheetColumn[]): KeptLayout | null {
  if (layout === null || typeof layout !== 'object' || !Array.isArray((layout as { columns?: unknown }).columns)) return null;
  const known = new Map(columns.map((column) => [column.key, column]));
  const seen = new Set<string>();
  const kept: KeptColumn[] = [];
  for (const column of (layout as { columns: unknown[] }).columns) {
    if (column === null || typeof column !== 'object') continue;
    const { key, width, hidden, pin } = column as Record<string, unknown>;
    if (typeof key !== 'string' || !known.has(key) || seen.has(key)) continue;
    seen.add(key);
    const one: KeptColumn = { key: known.get(key)!.key };
    if (Number.isInteger(width) && (width as number) >= 40 && (width as number) <= 1200) one.width = width as number;
    if (hidden === true) one.hidden = true;
    if (pin === 'left' || pin === 'right') one.pin = pin;
    kept.push(one);
  }
  const sorts = Array.isArray((layout as { sort?: unknown }).sort) ? (layout as { sort: unknown[] }).sort : [];
  const sort = sorts
    .filter((one): one is { key: string; dir: string } => one !== null && typeof one === 'object' && typeof (one as { key?: unknown }).key === 'string')
    .filter((one) => known.has(one.key) && known.get(one.key)!.sortable !== false && (one.dir === 'asc' || one.dir === 'desc'))
    .slice(0, 1)
    .map((one) => ({ key: known.get(one.key)!.key, dir: one.dir === 'asc' ? ('asc' as const) : ('desc' as const) }));
  return { columns: kept, sort, group: '', filters: [] };
}

export type KeyValueStore = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };

export function deviceStorage(): KeyValueStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export const layoutKey = (table: string, mode: LayoutMode) => `projects.sheet-layout.v1:${table}:${mode}`;

/** Preserve the kept order. Insert each run of new columns after its nearest kept predecessor in declaration order. */
function mergeLayoutColumns(kept: readonly KeptColumn[], defaults: readonly KeptColumn[], columns: readonly SheetColumn[]): KeptColumn[] {
  const known = new Set(kept.map(({ key }) => key));
  const byKey = new Map(defaults.map((column) => [column.key, column]));
  const following = new Map<string, KeptColumn[]>();
  const leading: KeptColumn[] = [];
  let run = leading;
  for (const { key, width, hidden } of columns) {
    if (known.has(key)) {
      run = [];
      following.set(key, run);
    } else {
      run.push(byKey.get(key) ?? { key, width, ...(hidden ? { hidden: true } : {}) });
    }
  }
  return [...leading, ...kept.flatMap((column) => [column, ...(following.get(column.key) ?? [])])];
}

/**
 * The grid's `savedLayout` hook for one sheet and one screen width. A layout that cannot be read or kept is the
 * sheet's first layout; a failed write leaves the grid working. Saving null (the first layout again) forgets it.
 */
export function layoutStore(storage: KeyValueStore | null, table: string, mode: LayoutMode, columns: readonly SheetColumn[], grown: readonly SheetColumn[] = columns, defaults?: readonly KeptColumn[]) {
  const key = layoutKey(table, mode);
  return {
    load(): KeptLayout | null {
      try {
        const raw = storage?.getItem(key) ?? null;
        const kept = raw === null ? null : keptLayout(JSON.parse(raw), columns);
        if (!kept || !defaults) return kept;
        return { ...kept, columns: mergeLayoutColumns(kept.columns, defaults, columns) };
      } catch {
        return null;
      }
    },
    save(layout: unknown) {
      try {
        const kept = keptLayout(layout, columns);
        if (kept === null) storage?.removeItem(key);
        else storage?.setItem(key, JSON.stringify(withoutGrownWidths(kept, columns, grown)));
      } catch {
        // Not kept on this device. The grid still works.
      }
    },
  };
}
