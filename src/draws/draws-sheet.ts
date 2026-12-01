/**
 * The Draws sheet's rows on the grid, from the engine's Draw Helper rows: a dark band for each category, its lines,
 * the lines' totals row, then the Contingency band with its charges and the add row. Pure, so it is tested without a
 * browser. Every figure comes from the engine (drawHelperRows, drawTotals); nothing is worked out again here except
 * the column sums of the totals row.
 */
import type { SheetColumn } from '../grid/layout.ts';
import type { DrawHelperRow, ProfitStatus } from './engine.ts';
import type { ContingencyRow, DrawBook } from './model.ts';
import { groupLinesForPacket } from './packet.ts';

/**
 * Item, Approved, Prior, This Draw, %, Left, Done, then the helper's columns past a heavier rule: Suggested and
 * Status. A banded sheet keeps the document's order: nothing sorts. The widths add up to 748 px, so all nine fit
 * beside the helper pane at a 1280 px window (751 px of room with a page scroll bar). Cells on this sheet have 4 px
 * of padding a side (draws.css). Measured at 14 px: Approved, Prior, This Draw and Left hold $9,999,999.99 in the
 * totals row's semibold (89 px); Suggested holds a line's $999,999.99 (74 px); Status the longest word, "Above
 * target" (71 px). Item gives the most; a long name ends in an ellipsis and the row's other cells stay whole.
 */
export const drawColumns: SheetColumn[] = [
  { key: 'item', title: 'Item', type: 'text', width: 104, sortable: false, pin: 'left', grow: true },
  { key: 'approved', title: 'Approved', type: 'cents', width: 98, sortable: false },
  { key: 'prior', title: 'Prior', type: 'cents', width: 98, sortable: false },
  { key: 'thisDraw', title: 'This Draw', type: 'cents', width: 98, sortable: false },
  { key: 'percent', title: '%', type: 'number', width: 48, sortable: false },
  { key: 'left', title: 'Left', type: 'cents', width: 98, sortable: false },
  { key: 'done', title: 'Done', type: 'text', width: 40, sortable: false },
  { key: 'suggested', title: 'Suggested', type: 'cents', width: 84, sortable: false },
  { key: 'status', title: 'Status', type: 'text', width: 80, sortable: false },
];

/** On a phone: the line on two lines (its name, then the status word), and This Draw on the right. */
export const drawNarrow = { main: 'item', side: 'thisDraw', sideWidth: 112 };

/** The owner's four meanings, each with its word. Gray rows stay plain. */
export function statusWord(status: ProfitStatus): string {
  return status.label === 'Not calculated' ? 'Not figured' : status.label;
}

export type DrawTotalsRow = { approvedCents: number; priorCents: number; thisDrawCents: number; leftCents: number };

export type DrawSheetRow =
  | { kind: 'band'; key: string; className: 'row-band-category'; name: string }
  | { kind: 'line'; key: string; className: string; line: DrawHelperRow }
  | { kind: 'total'; key: 'total'; className: 'row-total'; label: string; totals: DrawTotalsRow }
  | { kind: 'contingency'; key: string; className: 'draws-contingency-row'; row: ContingencyRow; lineLabel: string | null }
  | { kind: 'add'; key: 'contingency-add'; className: 'draws-contingency-add' };

export const lineKey = (lineId: string) => `line:${lineId}`;
export const contingencyKey = (rowId: string) => `contingency:${rowId}`;

export function lineIdOfKey(key: string): string | null {
  return key.startsWith('line:') ? key.slice('line:'.length) : null;
}

/** The lines' column sums: approved, prior billing, this Draw and what is left. */
export function drawLineTotals(lines: readonly DrawHelperRow[]): DrawTotalsRow {
  const totals = { approvedCents: 0, priorCents: 0, thisDrawCents: 0, leftCents: 0 };
  for (const line of lines) {
    totals.approvedCents += line.approvedCents;
    totals.priorCents += line.priorBilledCents;
    totals.thisDrawCents += line.actualDrawCents;
    totals.leftCents += line.unusedAllowanceCents;
  }
  return totals;
}

/**
 * The sheet, in the order the Draw screen and packet use. A line is tinted by its state (green, yellow, red); a gray
 * line stays plain. The totals row sums the fixed-price lines only, so it sits under them, before Contingency.
 * The add row is there only while the Draw can still change.
 */
export function drawSheetRows(book: Pick<DrawBook, 'categories' | 'lines' | 'contingency'>, lines: readonly DrawHelperRow[], contingencyRows: readonly ContingencyRow[], editable: boolean): DrawSheetRow[] {
  const sheet: DrawSheetRow[] = [];
  for (const group of groupLinesForPacket(book, [...lines])) {
    sheet.push({ kind: 'band', key: `band:${group.categoryId}`, className: 'row-band-category', name: group.heading });
    for (const line of group.lines) {
      const tone = line.status.tone === 'gray' ? '' : ` tone-${line.status.tone}`;
      sheet.push({ kind: 'line', key: lineKey(line.lineId), className: `draws-line${tone}${line.done ? ' is-closed' : ''}`, line });
    }
  }
  sheet.push({ kind: 'total', key: 'total', className: 'row-total', label: 'Lines total', totals: drawLineTotals(lines) });
  sheet.push({ kind: 'band', key: 'band:contingency', className: 'row-band-category', name: book.contingency.label });
  for (const row of contingencyRows) {
    const line = row.attributedLineId ? book.lines.find((item) => item.lineId === row.attributedLineId) : undefined;
    sheet.push({ kind: 'contingency', key: contingencyKey(row.rowId), className: 'draws-contingency-row', row, lineLabel: line?.label ?? null });
  }
  if (editable) sheet.push({ kind: 'add', key: 'contingency-add', className: 'draws-contingency-add' });
  return sheet;
}
