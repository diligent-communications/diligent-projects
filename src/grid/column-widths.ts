import type { KeptColumn, SheetColumn } from './layout.ts';

/** The desktop widths are derived from the available sheet room, never a saved layout. */
export function grownColumns(
  columns: readonly SheetColumn[],
  room: number,
  layout: readonly KeptColumn[] = [],
  viewport = 1000,
  textWidths: ReadonlyMap<string, number> = new Map(),
): readonly SheetColumn[] {
  return fitColumns(columns, room, layout, viewport, textWidths).columns;
}

export function fitColumns(
  columns: readonly SheetColumn[],
  room: number,
  layout: readonly KeptColumn[] = [],
  viewport = 1000,
  textWidths: ReadonlyMap<string, number> = new Map(),
  helperBeside = false,
) {
  // Keep the compact layout's existing gutter and 16 px increments.
  const responsive = columns.some((column) => column.drop !== undefined || column.coveredByHelper);
  const compact = !responsive && viewport < 1000;
  const kept = new Map(compact ? [] : layout.map((column) => [column.key, column]));
  const hidden = new Set<string>();
  const plans = columns.flatMap((column) => {
    const saved = kept.get(column.key);
    if (!compact && ((saved ? saved.hidden : column.hidden) || (helperBeside && column.coveredByHelper && !saved?.shown))) {
      hidden.add(column.key);
      return [];
    }
    const fixed = saved?.width;
    const measured = textWidths.get(column.key) ?? 0;
    const declaredMin = column.minWidth ?? (fixed === undefined ? column.width : Math.min(80, column.width));
    const min = column.type === 'cents' && column.fitText ? Math.max(measured, declaredMin) : declaredMin;
    const preferred = fixed ?? Math.max(column.width, measured);
    return [{ column, fixed, min, width: Math.min(column.maxWidth ?? Infinity, Math.max(min, preferred)) }];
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

  const dropping = plans.filter(({ column }) => column.drop !== undefined && !kept.get(column.key)?.shown)
    .sort((a, b) => a.column.drop! - b.column.drop!);
  for (const { column, width } of dropping) {
    if (spare >= 0) break;
    hidden.add(column.key);
    spare += width;
  }

  const step = compact ? 16 : 1;
  let growing = plans.filter(({ column, fixed, width }) => !hidden.has(column.key) && fixed === undefined && column.grow && width < (column.maxWidth ?? Infinity));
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
    width !== column.width && (fixed === undefined || column.minWidth !== undefined || column.maxWidth !== undefined ||
      (column.type === 'cents' && column.fitText)))
    .map(({ column, width }) => [column.key, width]));
  return {
    columns: widths.size ? columns.map((column) => widths.has(column.key) ? { ...column, width: widths.get(column.key)! } : column) : columns,
    hidden,
  };
}
