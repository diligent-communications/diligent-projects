import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDrawCommand, type CommandContext, type DrawCommand } from './commands.ts';
import { grownColumns } from '../grid/layout.ts';
import { columnsAtWidth, costPlusDrawColumns, drawColumns, drawLineTotals, drawNarrow, drawSheetRows, lineIdOfKey, lineKey, lineLimitCell, statusWord } from './draws-sheet.ts';
import { drawHelperRows, drawTotals } from './engine.ts';
import { syntheticDrawBook } from './fixtures.ts';
import type { DrawBook } from './model.ts';
import { groupLinesForPacket } from './packet.ts';

let sequence = 0;
function context(): CommandContext {
  sequence += 1;
  return { actor: { kind: 'person', label: 'Synthetic person' }, requestId: `req-${sequence}`, now: '2026-11-30T12:00:00.000Z', chargeId: `chg-${sequence}` };
}

function run(book: DrawBook, ...commands: DrawCommand[]): DrawBook {
  return commands.reduce((current, command) => applyDrawCommand(current, command, context()), book);
}

/** One Draw with each of the owner's four meanings. Markup is 20% on the site and framing lines, 25% on paint. */
function fourTones(): DrawBook {
  const costAndBill = (lineId: string, costCents: number, billCents: number): DrawCommand[] => [
    { type: 'set_manual_cost', lineId, manualCostCents: costCents },
    { type: 'set_line_amount', drawId: 'd1', lineId, currentCents: billCents },
  ];
  return run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    ...costAndBill('ln-foundation', 100_000, 150_000), // target $1,200: above it
    ...costAndBill('ln-walls', 1_000_000, 1_100_000), // target $12,000: below it, not a loss
    ...costAndBill('ln-grading', 200_000, 100_000), // billed under cost: a loss
    ...costAndBill('ln-paint-a', 100_000, 125_000), // exactly the target (25% markup on this line)
    { type: 'add_contingency_row', drawId: 'd1', row: { rowId: 'c1', description: 'Extra footing', amountCents: 20_000, attributedLineId: 'ln-foundation', costCode: null } },
  );
}

function sheetFor(book: DrawBook, editable = true) {
  const draw = book.draws.find((item) => item.drawId === 'd1')!;
  const lines = groupLinesForPacket(book, drawHelperRows(book, 'd1')).flatMap((group) => group.lines);
  return { lines, sheet: drawSheetRows(book, lines, draw.contingencyRows, editable) };
}

test('Draws sheet: nine columns, the helper columns last, nothing sorts, This Draw on the right on a phone', () => {
  assert.deepEqual(drawColumns.map((column) => column.title), ['Item', 'Approved', 'Prior', 'This Draw', '%', 'Left', 'Done', 'Suggested', 'Status']);
  assert.ok(drawColumns.every((column) => column.sortable === false), 'a banded sheet keeps the document order');
  assert.deepEqual([drawNarrow.main, drawNarrow.side], ['item', 'thisDraw']);
  // All nine fit beside the helper pane at a 1280 px window: 751 px of room with the page's scroll bar showing.
  assert.ok(drawColumns.reduce((sum, column) => sum + column.width, 0) <= 751);
  // With 4 px of padding a side, the totals' $9,999,999.99 in semibold (89 px) fits Approved, Prior, This Draw and Left.
  for (const key of ['approved', 'prior', 'thisDraw', 'left']) assert.ok(drawColumns.find((column) => column.key === key)!.width >= 89 + 9, key);
});

test('Item grows only at 1000 px and wider', () => {
  const itemWidth = (columns: readonly { key: string; width: number }[]) => columns.find((column) => column.key === 'item')?.width;
  for (const width of [360, 600, 999]) {
    const fixed = columnsAtWidth(drawColumns, width);
    const plus = columnsAtWidth(costPlusDrawColumns, width);
    assert.equal(fixed.find((column) => column.key === 'item')?.grow, false, `${width} px fixed-price does not grow`);
    assert.equal(plus.find((column) => column.key === 'item')?.grow, false, `${width} px Cost-Plus does not grow`);
    assert.equal(itemWidth(grownColumns(fixed, 1360)), 104, `${width} px fixed-price Item stays declared`);
    assert.equal(itemWidth(grownColumns(plus, 1360)), 152, `${width} px Cost-Plus Item stays declared`);
  }
  for (const width of [1000, 1280, 1920]) {
    assert.equal(columnsAtWidth(drawColumns, width).find((column) => column.key === 'item')?.grow, true, `${width} px Item grows`);
    assert.equal(itemWidth(grownColumns(columnsAtWidth(drawColumns, width), 1360)), 716, `${width} px fixed-price Item grows`);
    assert.equal(itemWidth(grownColumns(columnsAtWidth(costPlusDrawColumns, width), 1360)), 764, `${width} px Cost-Plus Item grows`);
  }
});

test('Draws columns grow Item and only Item', () => {
  const widthOf = (columns: readonly { key: string; width: number }[]) => Object.fromEntries(columns.map((column) => [column.key, column.width]));
  const fixed = widthOf(drawColumns);
  const plus = widthOf(costPlusDrawColumns);
  assert.equal(drawColumns.find((column) => column.key === 'item')?.grow, true);
  assert.equal(costPlusDrawColumns.find((column) => column.key === 'item')?.grow, true);
  assert.deepEqual(drawColumns.filter((column) => column.grow).map((column) => column.key), ['item']);
  assert.deepEqual(costPlusDrawColumns.filter((column) => column.grow).map((column) => column.key), ['item']);
  const rooms = [
    [748, 104, 152],
    [752, 108, 156],
    [880, 236, 284],
    [1360, 716, 764],
  ] as const;
  for (const [room, item, plusItem] of rooms) {
    const grown = grownColumns(drawColumns, room);
    const grownPlus = grownColumns(costPlusDrawColumns, room);
    assert.equal(grown.find((column) => column.key === 'item')?.width, item, `fixed-price Item at ${room}`);
    assert.equal(grownPlus.find((column) => column.key === 'item')?.width, plusItem, `Cost-Plus Item at ${room}`);
    for (const column of grown) {
      if (column.key === 'item') continue;
      assert.equal(column.width, fixed[column.key], `${column.key} at ${room}`);
    }
    for (const column of grownPlus) {
      if (column.key === 'item') continue;
      assert.equal(column.width, plus[column.key], `Cost-Plus ${column.key} at ${room}`);
    }
  }
});

test('Draws sheet: tinted category rows, lines total, Change orders controls and the Contingency rows', () => {
  const { sheet } = sheetFor(fourTones());
  assert.deepEqual(sheet.map((row) => [row.key, row.className]), [
    ['band:cat-site', 'row-band-category'],
    ['line:ln-foundation', 'draws-line tone-green'],
    ['line:ln-grading', 'draws-line tone-red'],
    ['band:cat-frame', 'row-band-category'],
    ['line:ln-walls', 'draws-line tone-yellow'],
    ['band:cat-finish', 'row-band-category'],
    ['line:ln-paint-a', 'draws-line'],
    ['line:ln-paint-b', 'draws-line'],
    ['total', 'row-total'],
    ['band:change-orders', 'row-band-category'],
    ['change-orders-add', 'draws-contingency-add'],
    ['change-orders-total', 'row-total'],
    ['band:contingency', 'row-band-category'],
    ['contingency:c1', 'draws-contingency-row'],
    ['contingency-add', 'draws-contingency-add'],
  ]);
  const words = sheet.flatMap((row) => (row.kind === 'line' ? [[row.line.lineId, statusWord(row.line.status)]] : []));
  assert.deepEqual(words, [
    ['ln-foundation', 'Above target'],
    ['ln-grading', 'Loss'],
    ['ln-walls', 'Below target'],
    ['ln-paint-a', 'At target'],
    ['ln-paint-b', 'Not figured'],
  ]);
  const charge = sheet.find((row) => row.kind === 'contingency');
  assert.equal(charge?.kind === 'contingency' && charge.lineLabel, 'Foundation');
  assert.equal(lineIdOfKey(lineKey('ln-walls')), 'ln-walls');
  assert.equal(lineIdOfKey('contingency:c1'), null);
});

test('Draws sheet: the lines total sums approved, prior, this Draw and left, and this Draw matches the engine', () => {
  const book = fourTones();
  const { lines, sheet } = sheetFor(book);
  const total = sheet.find((row) => row.key === 'total');
  assert.ok(total && total.kind === 'total');
  assert.equal(total.label, 'Lines total', 'a Fixed-Price-only job keeps Lines total');
  assert.deepEqual(total.totals, drawLineTotals(lines));
  assert.equal(total.totals.thisDrawCents, drawTotals(book, 'd1').fixedPriceCents);
  assert.equal(total.totals.thisDrawCents, 150_000 + 1_100_000 + 100_000 + 125_000);
  assert.equal(total.totals.approvedCents, 1_000_000 + 2_400_000 + 300_000 + 450_000 + 150_000);
  assert.equal(total.totals.leftCents, total.totals.approvedCents - total.totals.priorCents - total.totals.thisDrawCents);
});

test('Draws sheet: a finished line is closed, and an issued Draw has no add row', () => {
  const closed = run(fourTones(), { type: 'mark_line_done', lineId: 'ln-paint-b', done: true });
  const { sheet } = sheetFor(closed);
  assert.equal(sheet.find((row) => row.key === 'line:ln-paint-b')?.className, 'draws-line is-closed');
  const locked = sheetFor(closed, false).sheet;
  assert.equal(locked.at(-1)?.kind, 'contingency', 'no add row once the Draw cannot change');
});

test('Cost-Plus uses the accepted estimate, recorded ceiling and remaining capacity separately', () => {
  const book = syntheticDrawBook();
  const foundation = book.lines[0]!;
  Object.assign(foundation, { pricing: 'cost_plus', markupBps: 1000, manualCostCents: 5 });
  const mixed = run(book, { type: 'create_draft', drawId: 'd1' },
    { type: 'set_line_amount', drawId: 'd1', lineId: foundation.lineId, currentCents: 6 });
  const { lines, sheet } = sheetFor(mixed);
  const row = lines.find((line) => line.lineId === foundation.lineId)!;
  assert.equal(row.approvedCents, foundation.approvedCents);
  assert.equal(lineLimitCell(row, false), 0);
  assert.equal(lineLimitCell(row, true), 6);
  assert.equal(sheet[sheet.findIndex((item) => item.key === 'band:cat-site') + 1]?.key, lineKey(foundation.lineId));
  const mixedTotal = sheet.find((item) => item.key === 'total');
  assert.ok(mixedTotal?.kind === 'total');
  assert.equal(mixedTotal.label, 'Fixed-price total', 'Cost-Plus lines sit above this row and are not in its sum');
  assert.deepEqual(mixedTotal.totals, drawLineTotals(lines.filter((line) => line.pricing !== 'cost_plus')));
  assert.deepEqual(row.status, { label: 'At target', tone: 'gray' });
  assert.deepEqual(costPlusDrawColumns.map((column) => column.title), ['Item', 'Estimate', 'Prior', 'This Draw', 'Billable', 'Done', 'Suggested', 'Status']);

  mixed.pricing = 'cost_plus';
  for (const item of mixed.lines) item.pricing = 'cost_plus';
  const whole = sheetFor(mixed);
  const missing = whole.lines.find((line) => line.lineId === 'ln-paint-b')!;
  assert.equal(missing.unusedAllowanceCents, 0);
  assert.equal(lineLimitCell(missing, false), null);
  assert.equal(lineLimitCell(missing, true), null);
  const wholeTotal = whole.sheet.find((item) => item.key === 'total');
  assert.ok(wholeTotal?.kind === 'total');
  assert.equal(wholeTotal.label, 'Lines total', 'a job whose every line is Cost-Plus keeps Lines total');
  assert.equal(wholeTotal.totals.billableCents, null);
});

test('approved and draft change orders sit between bid lines and Contingency with their own totals', () => {
  const book = run(
    fourTones(),
    { type: 'add_change_order', changeOrder: { changeOrderId: 'co-draft', description: 'Extra panel', amountCents: 2_000 } },
    { type: 'add_change_order', changeOrder: { changeOrderId: 'co-approved', description: 'Add a side door', amountCents: 10_000, attributedLineId: 'ln-foundation' } },
    { type: 'approve_change_order', changeOrderId: 'co-approved', approvedBy: 'Synthetic Customer', approvedOn: '2026-11-30' },
    { type: 'create_draft', drawId: 'earlier' },
    { type: 'set_line_amount', drawId: 'earlier', lineId: 'co-approved', currentCents: 3_000 },
    { type: 'set_tax_rate', drawId: 'earlier', taxRateBps: 0 },
    { type: 'issue_draw', drawId: 'earlier' },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'co-approved', currentCents: 2_000 },
  );
  const { sheet } = sheetFor(book);
  assert.deepEqual(sheet.slice(8).map((row) => row.key), [
    'total', 'band:change-orders', 'line:co-approved', 'line:co-draft', 'change-orders-add',
    'change-orders-total', 'band:contingency', 'contingency:c1', 'contingency-add',
  ]);
  const approved = sheet.find((row) => row.key === 'line:co-approved');
  assert.ok(approved?.kind === 'line');
  assert.equal(approved.line.label, 'CO 1 · Add a side door');
  const draft = sheet.find((row) => row.key === 'line:co-draft');
  assert.ok(draft?.kind === 'change-order-draft');
  assert.equal(draft.order.amountCents, 2_000);
  assert.equal(draft.className, 'draws-line');
  const ordersTotal = sheet.find((row) => row.key === 'change-orders-total');
  assert.ok(ordersTotal?.kind === 'total');
  assert.deepEqual(ordersTotal.totals, { approvedCents: 10_000, priorCents: 3_000, thisDrawCents: 2_000, leftCents: 5_000 });
  const linesTotal = sheet.find((row) => row.key === 'total');
  assert.ok(linesTotal?.kind === 'total');
  assert.deepEqual(linesTotal.totals, { approvedCents: 4_300_000, priorCents: 0, thisDrawCents: 1_475_000, leftCents: 2_825_000 });
  assert.deepEqual(drawTotals(book, 'd1').charges, [
    { kind: 'fixed-price', amountCents: 1_475_000 },
    { kind: 'change-orders', amountCents: 2_000 },
    { kind: 'contingency', amountCents: 20_000 },
  ]);
});
