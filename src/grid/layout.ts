/**
 * A sheet's visit layout lives in memory. Only an explicit Save view keeps a wide layout on the device.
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

/**
 * Each visible automatic column takes a share of the room inside the sheet's
 * scroll holder that the current layout leaves, with its declaration as a floor.
 */
export function grownColumns(
  columns: readonly SheetColumn[],
  room: number,
  layout: readonly KeptColumn[] = [],
  viewport = 1000,
): readonly SheetColumn[] {
  // Keep the compact layout's existing gutter and 16 px increments.
  const compact = viewport < 1000;
  const kept = new Map(layout.map((column) => [column.key, column]));
  const visible = compact ? columns : columns.filter((column) => {
    const previous = kept.get(column.key);
    return !(previous ? previous.hidden : column.hidden);
  });
  const growing = visible.filter((column) => column.grow && (compact || !kept.get(column.key)?.width));
  if (growing.length === 0) return columns;
  const used = visible.reduce((sum, column) => sum + ((compact ? undefined : kept.get(column.key)?.width) ?? column.width), 0);
  const spare = Math.max(0, Math.floor(room) - used - (compact ? 16 : 0));
  const step = compact ? 16 : 1;
  const share = Math.floor(spare / growing.length / step) * step;
  let remainder = compact ? 0 : spare % growing.length;
  if (!share && !remainder) return columns;
  return columns.map((column) => {
    if (!growing.includes(column)) return column;
    const extra = remainder > 0 ? 1 : 0;
    remainder -= extra;
    return { ...column, width: column.width + share + extra };
  });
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
  return { columns: columns.map(({ key, width, pin, hidden, grow }) => ({
    key, ...(grow ? {} : { width }), ...(pin ? { pin } : {}), ...(hidden ? { hidden } : {}),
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
        columns: effective.columns.map(({ key, width, hidden, pin }) => [key, width, hidden, pin]),
        sort: effective.sort,
      });
    };
    const changed = () => mode === 'wide' && comparable(current) !== comparable(saved);
    const automatic = new Map<string, number>();
    let lastReported: KeptLayout | null = null;
    return {
      // The pinned grid calls this pair when it opens and after every presentation change.
      load: () => current,
      save(layout: unknown) {
        const kept = keptLayout(layout, declared);
        if (mode === 'wide' && kept) {
          const widths = new Map(current?.columns.map(({ key, width }) => [key, width]));
          const previous = new Map(lastReported?.columns.map(({ key, width }) => [key, width]));
          lastReported = { ...kept, columns: kept.columns.map((column) => ({ ...column })) };
          // A move or resize reports every width; a later sort can report the same snapshot again.
          for (const column of kept.columns) {
            const autoWidth = automatic.get(column.key);
            if (widths.get(column.key) === undefined && autoWidth !== undefined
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
      autoWidths(room: number, viewport: number) {
        const layout = current?.columns ?? standard.columns;
        const fixed = new Map(layout.map(({ key, width }) => [key, width]));
        automatic.clear();
        for (const column of grownColumns(declared, room, layout, viewport)) {
          if (column.grow && fixed.get(column.key) === undefined) automatic.set(column.key, column.width);
        }
        return automatic;
      },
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
