/**
 * Draw columns and banded rows for the shared grid. The engine supplies Draw Helper rows, and sheet-figures
 * reads the book and the frozen packets for the rest of the figures.
 */
import type { SheetColumn } from '../grid/layout.ts';
import { attributedDrawLabel, attributedDrawLine, type DrawHelperRow, type ProfitStatus } from './engine.ts';
import { ownValue, type DrawInvoiceFact } from './client.ts';
import { checkedSum, isBillingHeld, type ChangeOrder, type ContingencyRow, type Draw, type DrawBook } from './model.ts';
import { groupLinesForPacket } from './packet.ts';
import { lineFinish, lineLimitCell, sheetContingencyCharges, sheetDrawNumber, sumKnown, wholeJobFigures, type DrawColumnAmounts, type WholeJobFigures } from './sheet-figures.ts';

export const drawColumnKey = (drawId: string) => `draw:${drawId}`;

export function pendingDrawNumber(draws: readonly Draw[]): number {
  return draws.filter((draw) => draw.status === 'issued' && draw.issue).length + 1;
}

/** Only the first draft in sheet order claims the next visible number. */
export function drawNumbers(draws: readonly Draw[]) {
  const firstDraft = draws.find((draw) => draw.status === 'draft');
  const next = pendingDrawNumber(draws);
  return new Map(draws.map((draw) => [draw.drawId,
    draw.status === 'issued' ? sheetDrawNumber(draw) : draw === firstDraft ? next : undefined,
  ]));
}

export function drawPickerLabel(draw: Draw, number: number | undefined, invoice?: DrawInvoiceFact, after?: number): string {
  const status = draw.status === 'draft' ? 'draft' : invoice?.status === 'void' ? 'void' : 'issued';
  const final = drawKindLabel(draw) === 'Final Draw' ? ', Final' : '';
  return number === undefined ? `Draft after Draw ${after}${final}` : `Draw ${number}, ${status}${final}`;
}

const moneyColumn = (key: string, title: string, width = 100): SheetColumn =>
  ({ key, title, type: 'cents', width, fitText: true, sortable: false });

/** Prior is off by default. On a phone, the line panel carries Note. */
export function drawColumns(draws: readonly Draw[], selected: Draw | null, costPlusJob: boolean, invoices?: Record<string, DrawInvoiceFact>, narrow = false): SheetColumn[] {
  const selectedNumber = selected?.issue?.drawNumber;
  const numbers = drawNumbers(draws);
  const available = narrow ? draws.filter((draw) => draw.drawId === selected?.drawId) : draws;
  const dynamic = available.map((draw): SheetColumn => {
    const number = sheetDrawNumber(draw);
    const invoice = ownValue(invoices, draw.drawId);
    const invoiceNumber = invoice?.number ?? draw.issue?.invoiceNumber;
    const shownNumber = numbers.get(draw.drawId);
    const state = draw.status === 'draft' ? 'Draft' : invoice?.status === 'void' ? 'Void' : 'Issued';
    const subtitle = [
      ...(drawKindLabel(draw) === 'Final Draw' ? ['Final'] : []),
      shownNumber === undefined ? `after Draw ${pendingDrawNumber(draws)}` : state,
      ...(invoiceNumber && draw.issue ? [invoiceNumber] : []),
    ].join(' · ');
    const tone = draw.drawId === selected?.drawId ? ' is-selected-draw'
      : number !== undefined && selectedNumber !== undefined && number > selectedNumber ? ' is-later-draw' : '';
    return {
      ...moneyColumn(drawColumnKey(draw.drawId), shownNumber === undefined ? 'Draft' : `Draw ${shownNumber}`, draw.drawId === selected?.drawId && draw.status === 'draft' ? 112 : 100),
      subtitle,
      className: `draw-amount-column${tone}`,
    };
  });
  const item: SheetColumn = {
    key: 'item', title: 'Estimate line', type: 'text', width: narrow ? 200 : 280, sortable: false, pin: 'left',
    ...(narrow ? {} : { minWidth: 280, grow: true }),
  };
  const note: SheetColumn = { key: 'note', title: 'Note', type: 'text', width: 160, sortable: false, drop: 1 };
  // The grid's Columns menu can reveal any declared column. A phone only declares its two columns.
  if (narrow) return [item, ...dynamic];
  return [
    item,
    moneyColumn('approved', 'Approved'),
    ...dynamic,
    ...(costPlusJob ? [note] : []),
    { ...moneyColumn('prior', 'Prior'), hidden: true },
    ...(costPlusJob ? [] : [{ key: 'percent', title: '%', type: 'number' as const, width: 48, sortable: false }, note]),
    moneyColumn('left', 'Left'),
    moneyColumn('final', 'Final'),
    moneyColumn('difference', 'Difference'),
    { key: 'done', title: 'Done', type: 'text', width: 48, sortable: false },
    { ...moneyColumn('suggested', 'Suggested'), coveredByHelper: true, className: 'col-rule-before' },
    { key: 'status', title: 'Status', type: 'text', width: 100, sortable: false, coveredByHelper: true },
  ];
}

/** On a phone: the line and its status on the left, and only the selected Draw's amount on the right. */
export const drawNarrow = (drawId: string) => ({ main: 'item', side: drawColumnKey(drawId), sideWidth: 156 });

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

type AttributableRow = Extract<DrawSheetRow, { kind: 'line' | 'change-order-draft' | 'contingency' }>;

export const drawShowOptions = ['All', 'Billed on this Draw', 'Left to bill', 'Closed'] as const;
export type DrawShow = typeof drawShowOptions[number];

export const lineKey = (lineId: string) => `line:${lineId}`;
export const contingencyKey = (rowId: string) => `contingency:${rowId}`;

export function lineIdOfKey(key: string): string | null {
  return key.startsWith('line:') ? key.slice('line:'.length) : null;
}

/**
 * A subtotal keeps its existing line membership across all Draw columns. On a held-by-basis sheet, derived Approved,
 * Left, Final and Difference subtotals are suppressed so they do not read as operative contract or balance figures,
 * while exact per-Draw billed and draft amounts stay intact.
 */
export function drawLineTotals(lines: readonly DrawHelperRow[], columns: DrawColumnAmounts, billingHeld = false): DrawTotalsRow {
  const priorCents = checkedSum(lines.map((line) => line.priorBilledCents));
  const amounts = Object.fromEntries([...columns].map(([drawId, { lines: entries }]) =>
    [drawId, checkedSum(lines.map((line) => entries.get(line.lineId) ?? 0))]));
  if (billingHeld) {
    return { approvedCents: null, priorCents, leftCents: null, finalCents: null, differenceCents: null, amounts };
  }
  return {
    approvedCents: sumKnown(lines.map((line) => line.approvedCents)),
    priorCents,
    leftCents: sumKnown(lines.map((line) => lineLimitCell(line, false))),
    finalCents: sumKnown(lines.map((line) => lineFinish(line).finalCents)),
    differenceCents: sumKnown(lines.map((line) => lineFinish(line).differenceCents)),
    amounts,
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
      lineLabel: row.attributedLineId ? attributedDrawLabel(book, row.attributedLineId) : null,
    } satisfies AttributableRow,
    parentId: row.attributedLineId,
  }));
  const parentKeys = new Set([...bidLines.map((line) => lineKey(line.lineId)), ...orderRows.map(({ row }) => row.key)]);
  const children = new Map<string, AttributableRow[]>();
  for (const { row, parentId } of [...orderRows, ...charges]) {
    if (!parentId) continue;
    const parent = lineKey(attributedDrawLine(book, parentId)?.lineId ?? parentId);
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
      if (!item?.itemId || item.group) {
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
  const held = isBillingHeld(book);
  const costPlusJob = book.pricing === 'cost_plus';
  const totaledLines = bidLines.filter((line) => (line.pricing === 'cost_plus') === costPlusJob);
  const totals = drawLineTotals(totaledLines, columns, held);
  if (costPlusJob) {
    totals.billableCents = held ? null : totals.leftCents;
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
    const orderTotals = drawLineTotals(approved.map(({ line }) => line), columns, held);
    if (costPlusJob) orderTotals.billableCents = held ? null : orderTotals.approvedCents;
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

function isDrawSheetLine(row: DrawSheetRow): row is AttributableRow {
  return row.kind === 'line' || row.kind === 'change-order-draft' || row.kind === 'contingency';
}

/** Project the fully built sheet. A matching attached charge keeps its displayed parent as context. */
export function drawSheetView(sheet: readonly DrawSheetRow[], book: DrawBook, drawId: string,
  amounts: DrawColumnAmounts, filter: string, show: DrawShow,
) {
  const lines = sheet.filter(isDrawSheetLine);
  const total = lines.length;
  const query = filter.trim().toLowerCase();
  if (!query && show === 'All') return { sheet, shown: total, total };

  const categories = new Map(book.categories.map((category) => [category.categoryId, category]));
  const bookLines = new Map(book.lines.map((line) => [line.lineId, line]));
  const orders = new Map(book.changeOrders?.map((order) => [order.changeOrderId, order]));
  const column = amounts.get(drawId)?.lines;
  const parents = new Map<string, string>();
  const matching = new Set<string>();
  const visible = new Set<string>();
  for (const row of lines) {
    const line = row.kind === 'line' ? row.line : undefined;
    const item = line ? bookLines.get(line.lineId) : undefined;
    const order = row.kind === 'change-order-draft' ? row.order : line?.changeOrderId ? orders.get(line.changeOrderId) : undefined;
    const category = line ? categories.get(line.categoryId) : undefined;
    const charge = row.kind === 'contingency' ? row.row : undefined;
    const parentId = row.indented ? order?.attributedLineId ?? charge?.attributedLineId : undefined;
    const parent = parentId ? lineKey(attributedDrawLine(book, parentId)?.lineId ?? parentId) : undefined;
    if (parent) parents.set(row.key, parent);
    const text = [line?.label, line?.note, item?.itemName, item?.itemCode, category?.name, category?.code,
      order?.description, order?.number?.toString(), charge?.description, ...(line?.group?.children.map((child) => child.name) ?? [])];
    if (!query || (parent && matching.has(parent)) || text.some((value) => value?.toLowerCase().includes(query))) {
      matching.add(row.key);
      const billed = line ? column?.get(line.lineId) : row.kind === 'contingency' && row.drawId === drawId ? row.row.amountCents : undefined;
      if (show === 'All' || (show === 'Billed on this Draw' && billed !== undefined && billed !== 0)
        || (show === 'Left to bill' && line && line.unusedAllowanceCents > 0 && !(line.done && isBillingHeld(book))) || (show === 'Closed' && line?.done)) visible.add(row.key);
    }
  }
  // A displayed child follows its parent, so this also retains ancestors of nested changes, without changing their order.
  for (let index = lines.length - 1; index >= 0; index--) {
    const { key } = lines[index]!;
    const parent = parents.get(key);
    if (parent && visible.has(key)) visible.add(parent);
  }
  const shown = visible.size;
  const itemBands = new Map<string, string>();
  let category: string | undefined;
  let subsection: string | undefined;
  for (const row of sheet) {
    if (row.kind === 'band') {
      if (row.className === 'row-band-category') { category = row.key; subsection = undefined; }
      else subsection = row.key;
    } else if (row.kind === 'total') {
      visible.add(row.key);
      category = subsection = undefined;
    } else if (row.kind === 'add' || row.kind === 'change-order-add' || visible.has(row.key)) {
      visible.add(row.key);
      if (category) visible.add(category);
      const parent = parents.get(row.key);
      const item = row.kind === 'line' ? bookLines.get(row.line.lineId) : undefined;
      const itemBand = parent ? itemBands.get(parent)
        : item?.itemId && !item.group && subsection === `item-band:${item.categoryId}:${item.itemId}` ? subsection : undefined;
      if (itemBand) {
        itemBands.set(row.key, itemBand);
        visible.add(itemBand);
      }
    }
  }
  return { sheet: sheet.filter(({ key }) => visible.has(key)), shown, total };
}
