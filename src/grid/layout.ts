/**
 * A sheet's visit layout lives in memory. Only an explicit Save view keeps a wide layout on the device.
 */
import { fitColumns } from './column-widths.ts';
export { grownColumns } from './column-widths.ts';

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
  minWidth?: number;
  maxWidth?: number;
  /** Automatic columns give way in ascending order, as far as their minimum. */
  shrink?: number;
  /** Fit the displayed text before giving any spare width to growing columns. */
  fitText?: boolean;
  /** Give up the column, in ascending order, if the other columns need its room. */
  drop?: number;
  /** The beside helper displays this column's information. An overlay keeps the underlying columns. */
  coveredByHelper?: boolean;
};

export function automaticWidth(column: SheetColumn) {
  return column.grow || column.shrink !== undefined || column.fitText;
}

export type LayoutMode = 'wide' | 'narrow';

/** The two columns of a phone's two-line rows: the main cell, and the one value on the right. */
export type NarrowShape = { main: string; side: string; sideWidth: number };

export type KeptColumn = { key: string; width?: number; hidden?: true; shown?: true; pin?: 'left' | 'right' };
export type KeptLayout = { columns: KeptColumn[]; sort: { key: string; dir: 'asc' | 'desc' }[]; group: ''; filters: [] };

/** The layout a sheet opens with. Wide: every column at its width. Narrow: the main cell and the side value. */
export function defaultView(mode: LayoutMode, room: number, columns: readonly SheetColumn[], narrow: NarrowShape): {
  columns: KeptColumn[]; sort: KeptLayout['sort']; group: '';
} {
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
  return { columns: columns.map((column) => ({
    key: column.key, ...(automaticWidth(column) ? {} : { width: column.width }),
    ...(column.pin ? { pin: column.pin } : {}), ...(column.hidden ? { hidden: true } : {}),
  })), sort: [], group: '' };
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
    const { key, width, hidden, shown, pin } = column as Record<string, unknown>;
    if (typeof key !== 'string' || !known.has(key) || seen.has(key)) continue;
    seen.add(key);
    const one: KeptColumn = { key: known.get(key)!.key };
    if (Number.isInteger(width) && (width as number) >= 40 && (width as number) <= 1200) one.width = width as number;
    if (hidden === true) one.hidden = true;
    if (shown === true && !one.hidden && (known.get(key)!.drop !== undefined || known.get(key)!.coveredByHelper)) one.shown = true;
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

export function deviceStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export const viewKey = (view: string) => `projects.sheet-view.v1:${view}`;

export function discardOldLayouts(storage: Pick<Storage, 'length' | 'key' | 'removeItem'> | null) {
  try {
    if (!storage) return;
    for (let index = storage.length - 1; index >= 0; index--) {
      const key = storage.key(index);
      if (key?.startsWith('projects.sheet-layout.v1:')) storage.removeItem(key);
    }
  } catch {
    // An inaccessible browser store still opens the standard sheet.
  }
}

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

export function viewStore(storage: KeyValueStore | null, view: string, columns: readonly SheetColumn[]) {
  const key = viewKey(view);
  return {
    load(): KeptLayout | null {
      try {
        const raw = storage?.getItem(key) ?? null;
        return raw === null ? null : keptLayout(JSON.parse(raw), columns);
      } catch {
        return null;
      }
    },
    save(layout: KeptLayout | null): boolean {
      try {
        if (!storage) return false;
        if (layout === null) storage.removeItem(key);
        else storage.setItem(key, JSON.stringify(layout));
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** One instance per open app, shared by sheets that can unmount on navigation. */
export function createLayoutVisit(storage: () => KeyValueStore | null) {
  const wide = new Map<string, KeptLayout | null>();
  const phone = new Map<string, { layout: KeptLayout; side: string }>();

  return (view: string, mode: LayoutMode, declared: readonly SheetColumn[], room: number, narrow: NarrowShape) => {
    const standard = keptLayout(defaultView(mode, room, declared, narrow), declared)!;
    const defaults = defaultView(mode, room, declared, narrow).columns;
    const store = mode === 'wide' ? viewStore(storage(), view, declared) : null;
    const reconcileWide = (layout: KeptLayout | null) => {
      const kept = keptLayout(layout, declared);
      return kept && { ...kept, columns: mergeLayoutColumns(kept.columns, defaults, declared) };
    };
    let saved = reconcileWide(store?.load() ?? null);
    let current: KeptLayout | null = wide.has(view) ? reconcileWide(wide.get(view) ?? null) : saved;
    if (mode === 'narrow') {
      const previous = phone.get(view);
      current = previous && keptLayout(previous.layout, declared) || null;
      if (current && previous?.side !== narrow.side) {
        const side = standard.columns.find(({ key }) => key === narrow.side)!;
        const replaced = current.columns.filter(({ key }) => key !== narrow.side);
        const index = replaced.findIndex(({ key }) => key === previous?.side);
        replaced.splice(index === -1 ? 1 : index, index === -1 ? 0 : 1, side);
        current.columns = replaced;
      }
    }

    const comparable = (layout: KeptLayout | null) => {
      const effective = layout ?? standard;
      return JSON.stringify({
        columns: effective.columns.map(({ key, width, hidden, shown, pin }) => [key, width, hidden, shown, pin]),
        sort: effective.sort,
      });
    };
    const changed = () => mode === 'wide' && comparable(current) !== comparable(saved);
    const automatic = new Map<string, number>();
    let lastReported: KeptLayout | null = null;
    const responsive = new Set(declared.filter((column) => column.drop !== undefined || column.coveredByHelper).map((column) => column.key));
    const autoSizing = (room: number, viewport: number, textWidths?: ReadonlyMap<string, number>, helperBeside = false) => {
      const layout = current?.columns ?? standard.columns;
      const fixed = new Map(layout.map(({ key, width }) => [key, width]));
      const plan = fitColumns(declared, room, layout, viewport, textWidths, helperBeside);
      automatic.clear();
      const widths = new Map<string, number>();
      for (const column of plan.columns) {
        const width = fixed.get(column.key);
        if (automaticWidth(column) && width === undefined) {
          automatic.set(column.key, column.width);
          widths.set(column.key, column.width);
        } else if (width !== undefined && ((column.minWidth !== undefined && width < column.minWidth)
          || (column.maxWidth !== undefined && width > column.maxWidth)
          || (column.type === 'cents' && column.fitText && width < (textWidths?.get(column.key) ?? 0)))) {
          widths.set(column.key, column.width);
        }
      }
      return { widths, visibility: new Map([...responsive].map((key) => [key, !plan.hidden.has(key)])) };
    };
    return {
      // The pinned grid calls this pair when it opens and after every presentation change.
      load: () => current,
      save(layout: unknown) {
        const kept = keptLayout(layout, declared);
        if (mode === 'wide' && kept) {
          const prior = new Map((current?.columns ?? standard.columns).map((column) => [column.key, column]));
          const previous = new Map(lastReported?.columns.map(({ key, width }) => [key, width]));
          lastReported = { ...kept, columns: kept.columns.map((column) => ({ ...column })) };
          // A move or resize reports every width; a later sort can report the same snapshot again.
          for (const column of kept.columns) {
            const before = prior.get(column.key);
            if (responsive.has(column.key) && !column.hidden && (before?.hidden || before?.shown)) column.shown = true;
            const autoWidth = automatic.get(column.key);
            if (before?.width === undefined && autoWidth !== undefined
              && (column.width === Math.min(1200, autoWidth) || column.width === previous.get(column.key))) {
              delete column.width;
            }
          }
        } else {
          lastReported = null;
        }
        current = kept;
        if (mode === 'wide') wide.set(view, current);
        else if (current) phone.set(view, { layout: current, side: narrow.side });
        else phone.delete(view);
      },
      autoSizing,
      autoWidths: (room: number, viewport: number, textWidths?: ReadonlyMap<string, number>) => autoSizing(room, viewport, textWidths).widths,
      changed,
      saveView() {
        const toSave = comparable(current) === comparable(null) ? null : current;
        if (!changed() || !store?.save(toSave)) return false;
        saved = toSave;
        return true;
      },
    };
  };
}
