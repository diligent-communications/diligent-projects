/**
 * Draw columns and banded rows for the shared grid. The engine supplies Draw Helper rows, and sheet-figures
 * reads the book and the frozen packets for the rest of the figures.
 */
import type { SheetColumn } from '../grid/layout.ts';
import type { DrawHelperRow, ProfitStatus } from './engine.ts';
import { ownValue, type DrawInvoiceFact } from './client.ts';
import { checkedSum, type ChangeOrder, type ContingencyRow, type Draw, type DrawBook } from './model.ts';
import { groupLinesForPacket } from './packet.ts';
import { lineFinish, sheetContingencyCharges, sheetDrawNumber, wholeJobFigures, type DrawColumnAmounts, type WholeJobFigures } from './sheet-figures.ts';

/** Item grows into spare room from this window width. Below it the declared widths stay, including on a phone. */
export const ITEM_GROWS_FROM = 1000;

/** The declared columns, with Item's growth left off unless `grows` is set. */
export function columnsForGrowth<T extends SheetColumn>(columns: readonly T[], grows: boolean): readonly T[] {
  if (grows) return columns;
  return columns.map((column) => (column.grow ? { ...column, grow: false } : column));
}

/**
 * The columns the sheet uses at this window width. Item keeps `grow` only at {@link ITEM_GROWS_FROM} and wider.
 * The screen's media query uses that same value.
 */
export function columnsAtWidth<T extends SheetColumn>(columns: readonly T[], windowWidth: number): readonly T[] {
  return columnsForGrowth(columns, windowWidth >= ITEM_GROWS_FROM);
}

export const drawColumnKey = (drawId: string) => `draw:${drawId}`;

/** Prior is off by default. On a phone, the line panel carries Note. */
export function drawColumns(draws: readonly Draw[], selected: Draw | null, costPlusJob: boolean, invoices?: Record<string, DrawInvoiceFact>, narrow = false): SheetColumn[] {
  const selectedNumber = selected?.issue?.drawNumber;
  const available = narrow ? draws.filter((draw) => draw.drawId === selected?.drawId) : draws;
  const dynamic = available.map((draw): SheetColumn => {
    const number = sheetDrawNumber(draw);
    const invoice = ownValue(invoices, draw.drawId);
    const invoiceNumber = invoice?.number ?? draw.issue?.invoiceNumber;
    const state = draw.status === 'draft' ? 'Draft' : invoice?.status === 'void' ? 'Void' : 'Issued';
    const subtitle = [
      ...(drawKindLabel(draw) === 'Final Draw' ? ['Final'] : []),
      state,
      ...(invoiceNumber && draw.issue ? [invoiceNumber] : []),
    ].join(' · ');
    const tone = draw.drawId === selected?.drawId ? ' is-selected-draw'
      : number !== undefined && selectedNumber !== undefined && number > selectedNumber ? ' is-later-draw' : '';
    return {
      key: drawColumnKey(draw.drawId),
      title: number === undefined ? 'Draft' : `Draw ${number}`,
      subtitle,
      className: `draw-amount-column${tone}`,
      type: 'cents',
      width: 98,
      sortable: false,
    };
  });
  const item: SheetColumn = { key: 'item', title: 'Estimate line', type: 'text', width: 200, sortable: false, pin: 'left', grow: true };
  const note: SheetColumn = { key: 'note', title: 'Note', type: 'text', width: 160, sortable: false };
  // The grid's Columns menu can reveal any declared column. A phone only declares its two columns.
  if (narrow) return [item, ...dynamic];
  return [
    item,
    { key: 'approved', title: costPlusJob ? 'Estimate' : 'Approved', type: 'cents', width: 98, sortable: false },
    ...dynamic,
    ...(costPlusJob ? [note] : []),
    { key: 'prior', title: 'Prior', type: 'cents', width: 98, sortable: false, hidden: true },
    ...(costPlusJob ? [] : [{ key: 'percent', title: '%', type: 'number' as const, width: 48, sortable: false }, note]),
    { key: 'left', title: costPlusJob ? 'Billable' : 'Left', type: 'cents', width: 98, sortable: false },
    { key: 'final', title: 'Final', type: 'cents', width: 98, sortable: false },
    { key: 'difference', title: 'Difference', type: 'cents', width: 98, sortable: false },
    { key: 'done', title: 'Done', type: 'text', width: 40, sortable: false },
    { key: 'suggested', title: 'Suggested', type: 'cents', width: 84, sortable: false, className: 'col-rule-before' },
    { key: 'status', title: 'Status', type: 'text', width: 80, sortable: false },
  ];
}

/** On a phone: the line and its status on the left, and only the selected Draw's amount on the right. */
export const drawNarrow = (drawId: string) => ({ main: 'item', side: drawColumnKey(drawId), sideWidth: 112 });

export function editableDrawLineColumns(draw: Draw, costPlus: boolean): string[] {
  if (draw.status === 'issued') return [];
  return costPlus ? [drawColumnKey(draw.drawId), 'note'] : [drawColumnKey(draw.drawId), 'percent', 'note'];
}

/** An issued Draw uses the mark frozen in its packet. */
export function drawKindLabel(draw: Draw): 'Draw' | 'Final Draw' {
  return (draw.issue ? draw.issue.snapshot?.final : draw.final) ? 'Final Draw' : 'Draw';
}

/** The owner's four meanings, each with its word. Gray rows stay plain. */
export function statusWord(status: ProfitStatus): string {
  return status.label === 'Not calculated' ? 'Not figured' : status.label;
}

export type DrawTotalsRow = WholeJobFigures & { amounts: Record<string, number>; priorCents?: number; billableCents?: number | null };

export type DrawSheetRow =
  | { kind: 'band'; key: string; className: 'row-band-category' | 'row-band-sub'; name: string }
  | { kind: 'line'; key: string; className: string; line: DrawHelperRow; indented?: boolean }
  | { kind: 'total'; key: 'total' | 'change-orders-total' | 'whole-job'; className: 'row-total'; label: string; totals: DrawTotalsRow }
  | { kind: 'change-order-draft'; key: string; className: 'draws-line'; order: ChangeOrder; indented?: boolean }
  | { kind: 'change-order-add'; key: 'change-orders-add'; className: 'draws-contingency-add' }
  | { kind: 'contingency'; key: string; className: 'draws-contingency-row'; drawId: string; row: ContingencyRow; lineLabel: string | null; indented?: boolean }
  | { kind: 'add'; key: 'contingency-add'; className: 'draws-contingency-add' };

export const lineKey = (lineId: string) => `line:${lineId}`;
export const contingencyKey = (rowId: string) => `contingency:${rowId}`;

export function lineIdOfKey(key: string): string | null {
  return key.startsWith('line:') ? key.slice('line:'.length) : null;
}

/** A subtotal keeps its existing line membership across all Draw columns. */
export function drawLineTotals(lines: readonly DrawHelperRow[], columns: DrawColumnAmounts): DrawTotalsRow {
  return {
    approvedCents: checkedSum(lines.map((line) => line.approvedCents)),
    priorCents: checkedSum(lines.map((line) => line.priorBilledCents)),
    leftCents: checkedSum(lines.map((line) => line.unusedAllowanceCents)),
    finalCents: checkedSum(lines.map((line) => lineFinish(line).finalCents)),
    differenceCents: checkedSum(lines.map((line) => lineFinish(line).differenceCents)),
    amounts: Object.fromEntries([...columns].map(([drawId, { lines: entries }]) =>
      [drawId, checkedSum(lines.map((line) => entries.get(line.lineId) ?? 0))])),
  };
}

function bandName(name: string, code?: string): string {
  return code ? `${code} — ${name}` : name;
}

/**
 * Place extra work under its displayed parent using saved line IDs. Keep the membership of each subtotal
 * independent of placement, and keep the add rows with their bands at the foot.
 */
export function drawSheetRows(book: DrawBook, lines: readonly DrawHelperRow[], draws: readonly Draw[], columns: DrawColumnAmounts, editable: boolean): DrawSheetRow[] {
  const sheet: DrawSheetRow[] = [];
  const bidLines = lines.filter((line) => !line.changeOrderId);
  const bookLines = new Map(book.lines.map((line) => [line.lineId, line]));
  type AttributableRow = Extract<DrawSheetRow, { kind: 'line' | 'change-order-draft' | 'contingency' }>;
  const lineRow = (line: DrawHelperRow): AttributableRow => {
    const tone = line.status.tone === 'gray' ? '' : ` tone-${line.status.tone}`;
    return { kind: 'line', key: lineKey(line.lineId), className: `draws-line${tone}${line.done ? ' is-closed' : ''}`, line };
  };
  const orderLines = new Map(lines.filter((line) => line.changeOrderId).map((line) => [line.changeOrderId, line]));
  const orders = book.changeOrders ?? [];
  const approved = orders.flatMap((order) => {
    const line = orderLines.get(order.changeOrderId);
    return order.status === 'approved' && line ? [{ order, number: order.number, line }] : [];
  }).sort((a, b) => a.number - b.number);
  const orderRows = [
    ...approved.map(({ order, line }) => ({ row: lineRow(line), parentId: order.attributedLineId })),
    ...orders.filter((order) => order.status === 'draft').map((order) => ({
      row: { kind: 'change-order-draft', key: lineKey(order.changeOrderId), className: 'draws-line', order } satisfies AttributableRow,
      parentId: order.attributedLineId,
    })),
  ];
  const charges = sheetContingencyCharges(draws).map(({ drawId, row }) => ({
    row: {
      kind: 'contingency', key: contingencyKey(row.rowId), className: 'draws-contingency-row', drawId, row,
      lineLabel: row.attributedLineId ? bookLines.get(row.attributedLineId)?.label ?? null : null,
    } satisfies AttributableRow,
    parentId: row.attributedLineId,
  }));
  const parentKeys = new Set([...bidLines.map((line) => lineKey(line.lineId)), ...orderRows.map(({ row }) => row.key)]);
  const children = new Map<string, AttributableRow[]>();
  for (const { row, parentId } of [...orderRows, ...charges]) {
    if (!parentId) continue;
    const parent = lineKey(parentId);
    const siblings = children.get(parent);
    if (siblings) siblings.push(row);
    else children.set(parent, [row]);
  }
  const placed = new Set<string>();
  function append(row: AttributableRow, indented = false) {
    if (placed.has(row.key)) return;
    placed.add(row.key);
    sheet.push(indented ? { ...row, indented } : row);
    for (const child of children.get(row.key) ?? []) append(child, true);
  }
  for (const group of groupLinesForPacket(book, bidLines)) {
    sheet.push({ kind: 'band', key: `band:${group.categoryId}`, className: 'row-band-category', name: bandName(group.heading, group.code) });
    const items = new Map<string, DrawHelperRow[]>();
    for (const line of group.lines) {
      const itemId = bookLines.get(line.lineId)?.itemId;
      if (!itemId) continue;
      const siblings = items.get(itemId);
      if (siblings) siblings.push(line);
      else items.set(itemId, [line]);
    }
    for (const line of group.lines) {
      const item = bookLines.get(line.lineId);
      if (!item?.itemId) {
        append(lineRow(line));
        continue;
      }
      const siblings = items.get(item.itemId);
      if (!siblings) continue;
      items.delete(item.itemId);
      if (item.itemName && (item.itemCode || siblings.length > 1 || item.itemName !== line.label)) {
        sheet.push({
          kind: 'band', key: `item-band:${group.categoryId}:${item.itemId}`, className: 'row-band-sub',
          name: bandName(item.itemName, item.itemCode),
        });
      }
      for (const sibling of siblings) append(lineRow(sibling));
    }
  }
  const costPlusJob = book.pricing === 'cost_plus';
  const totaledLines = bidLines.filter((line) => (line.pricing === 'cost_plus') === costPlusJob);
  const totals = drawLineTotals(totaledLines, columns);
  if (costPlusJob) {
    totals.billableCents = totaledLines.some((line) => line.ceilingCents === null)
      ? null
      : checkedSum(totaledLines.map((line) => line.ceilingCents ?? 0));
  }
  // Cost-Plus lines stay in the bands above this row and are not in its sum. Name it as the packet does.
  // A Fixed-Price-only job, and a job whose every line is Cost-Plus, keeps "Lines total".
  const linesLabel = !costPlusJob && bidLines.some((line) => line.pricing === 'cost_plus') ? 'Fixed-price total' : 'Lines total';
  sheet.push({ kind: 'total', key: 'total', className: 'row-total', label: linesLabel, totals });
  const ordersAbove = orderRows.filter(({ row }) => placed.has(row.key)).length;
  const orderLabel = ordersAbove === 0 ? 'Change orders total' : `Change orders total (${ordersAbove} shown under their lines)`;
  if (editable || orderRows.length) {
    sheet.push({ kind: 'band', key: 'band:change-orders', className: 'row-band-category', name: 'Change orders' });
    for (const { row, parentId } of orderRows) {
      if (!parentId || !parentKeys.has(lineKey(parentId))) append(row);
    }
    // Still show every row if older saved links do not lead back to a visible root.
    for (const { row } of orderRows) append(row);
    if (editable) sheet.push({ kind: 'change-order-add', key: 'change-orders-add', className: 'draws-contingency-add' });
    const orderTotals = drawLineTotals(approved.map(({ line }) => line), columns);
    if (costPlusJob) orderTotals.billableCents = orderTotals.approvedCents;
    sheet.push({ kind: 'total', key: 'change-orders-total', className: 'row-total', label: orderLabel, totals: orderTotals });
  }
  sheet.push({ kind: 'band', key: 'band:contingency', className: 'row-band-category', name: book.contingency.label });
  for (const { row } of charges) append(row);
  if (editable) sheet.push({ kind: 'add', key: 'contingency-add', className: 'draws-contingency-add' });
  sheet.push({
    kind: 'total', key: 'whole-job', className: 'row-total', label: 'Total, whole job',
    totals: {
      ...wholeJobFigures(book, lines),
      amounts: Object.fromEntries([...columns].map(([drawId, { subtotalCents }]) => [drawId, subtotalCents])),
    },
  });
  return sheet;
}
