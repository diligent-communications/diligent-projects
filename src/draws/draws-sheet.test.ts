import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDrawCommand, type CommandContext, type DrawCommand } from './commands.ts';
import { drawColumns, drawLineTotals, drawNarrow, drawSheetRows, lineIdOfKey, lineKey, statusWord } from './draws-sheet.ts';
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

test('Draws sheet: a dark band per category, its lines tinted by state, the lines total, then the Contingency band, its charges and the add row', () => {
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
  const total = sheet.find((row) => row.kind === 'total');
  assert.ok(total && total.kind === 'total');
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
