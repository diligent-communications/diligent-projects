/**
 * The Estimate sheet's rows on the grid, from the model's table rows: a dark band for each category, its lines, and
 * a totals row at the foot (cost and charge). Pure, so it is tested without a browser. The charge total is the
 * model's own `estimateTotalLabel`, the same figure `estimate.read` gives agents.
 */
import { estimateTotalLabel, type EstimateTableRow, type LineTableRow } from '../estimate/model.ts';
import type { SheetColumn } from '../grid/layout.ts';

/**
 * Item, Quantity, Unit, Unit cost, Cost, Markup, Charge, Helper. A banded sheet keeps the document's order: nothing
 * sorts. The widths add up to 748 px, so all eight fit beside the helper pane at a 1280 px window (766 px of room,
 * with room left for a page scroll bar). Measured at 14 px with 8 px cell padding: Cost and Charge hold
 * $9,999,999.99 (in the totals row's semibold too), Unit cost $99,999.99, Quantity a five-digit number in its box,
 * Unit "allowance", Markup its heading, Helper the Manual cost word. Item gives the most; a long name ends in an
 * ellipsis and its row's other cells stay whole.
 */
export const estimateColumns: SheetColumn[] = [
  { key: 'item', title: 'Item', type: 'text', width: 132, sortable: false, pin: 'left', grow: true },
  { key: 'quantity', title: 'Quantity', type: 'number', width: 72, sortable: false },
  { key: 'unit', title: 'Unit', type: 'text', width: 80, sortable: false },
  { key: 'unitCost', title: 'Unit cost', type: 'cents', width: 88, sortable: false },
  { key: 'cost', title: 'Cost', type: 'cents', width: 108, sortable: false },
  { key: 'markup', title: 'Markup', type: 'text', width: 64, sortable: false },
  { key: 'charge', title: 'Charge', type: 'cents', width: 108, sortable: false },
  { key: 'helper', title: 'Helper', type: 'text', width: 96, sortable: false },
];

/** On a phone: the line on two lines, and Quantity on the right. */
export const estimateNarrow = { main: 'item', side: 'quantity', sideWidth: 112 };

export type EstimateSheetRow =
  | { kind: 'band'; key: string; className: 'row-band-category'; name: string }
  | { kind: 'line'; key: string; className: string; line: LineTableRow; overridden: boolean }
  | { kind: 'total'; key: 'total'; className: 'row-total'; label: string; costCents: number | null; chargeCents: number | null; complete: boolean };

export const lineKey = (lineId: string) => `line:${lineId}`;

export function lineIdOfKey(key: string): string | null {
  return key.startsWith('line:') ? key.slice('line:'.length) : null;
}

/**
 * The cost total: the sum of each line's cost used, over the lines that have a charge (as the charge total counts
 * them). Null when no line has one. Missing is never zero.
 */
export function estimateCostTotal(rows: readonly EstimateTableRow[]): number | null {
  let total = 0;
  let any = false;
  for (const row of rows) {
    if (row.kind !== 'line' || row.projection.chargeStatus !== 'ready' || row.projection.usedCostCents == null) continue;
    total += row.projection.usedCostCents;
    any = true;
  }
  return any ? total : null;
}

export function estimateSheetRows(rows: readonly EstimateTableRow[]): EstimateSheetRow[] {
  const sheet: EstimateSheetRow[] = [];
  for (const row of rows) {
    if (row.kind === 'category') {
      sheet.push({ kind: 'band', key: `band:${row.categoryId}`, className: 'row-band-category', name: row.name });
      continue;
    }
    const overridden = row.projection.link === 'overridden';
    // The only tinted row on Estimate: a line cut off from its calculation.
    sheet.push({ kind: 'line', key: lineKey(row.lineId), className: overridden ? 'estimate-line tone-red' : 'estimate-line', line: row, overridden });
  }
  const total = estimateTotalLabel([...rows]);
  sheet.push({ kind: 'total', key: 'total', className: 'row-total', label: total.label, costCents: estimateCostTotal(rows), chargeCents: total.cents, complete: total.incompleteCount === 0 });
  return sheet;
}
