import type { KeptColumn, SheetColumn } from './layout.ts';

/** The desktop widths are derived from the available sheet room, never a saved layout. */
export function grownColumns(
  columns: readonly SheetColumn[],
  room: number,
  layout: readonly KeptColumn[] = [],
  viewport = 1000,
  textWidths: ReadonlyMap<string, number> = new Map(),
): readonly SheetColumn[] {
  // Keep the compact layout's existing gutter and 16 px increments.
  const compact = viewport < 1000;
  const kept = new Map(compact ? [] : layout.map((column) => [column.key, column]));
  const visible = columns.filter((column) => {
    const saved = kept.get(column.key);
    return compact || !(saved ? saved.hidden : column.hidden);
  });
  const plans = visible.map((column) => {
    const fixed = kept.get(column.key)?.width;
    const min = column.minWidth ?? (fixed === undefined ? column.width : Math.min(80, column.width));
    const preferred = fixed ?? Math.max(column.width, textWidths.get(column.key) ?? 0);
    return { column, fixed, min, width: Math.min(column.maxWidth ?? Infinity, Math.max(min, preferred)) };
  });
  const available = Math.floor(room) - (compact ? 16 : 0);
  let spare = available - plans.reduce((sum, plan) => sum + plan.width, 0);

  if (spare < 0) {
    const giving = plans.filter(({ column, fixed }) => fixed === undefined && column.shrink !== undefined)
      .sort((a, b) => a.column.shrink! - b.column.shrink!);
    for (const plan of giving) {
      const give = Math.min(-spare, plan.width - plan.min);
      plan.width -= give;
      spare += give;
      if (spare === 0) break;
    }
  }

  const step = compact ? 16 : 1;
  let growing = plans.filter(({ column, fixed, width }) => fixed === undefined && column.grow && width < (column.maxWidth ?? Infinity));
  while (spare >= step && growing.length) {
    const share = Math.floor(spare / growing.length / step) * step;
    let remainder = compact ? 0 : spare % growing.length;
    for (const plan of growing) {
      const extra = share + (remainder-- > 0 ? 1 : 0);
      const growth = Math.min(spare, extra, (plan.column.maxWidth ?? Infinity) - plan.width);
      plan.width += growth;
      spare -= growth;
    }
    if (share === 0 && compact) break;
    growing = growing.filter(({ column, width }) => width < (column.maxWidth ?? Infinity));
  }

  const widths = new Map(plans.filter(({ column, width, fixed }) =>
    width !== column.width && (fixed === undefined || column.minWidth !== undefined || column.maxWidth !== undefined))
    .map(({ column, width }) => [column.key, width]));
  return widths.size ? columns.map((column) => widths.has(column.key) ? { ...column, width: widths.get(column.key)! } : column) : columns;
}
