import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDrawCommand, type CommandContext, type DrawCommand } from './commands.ts';
import { createLayoutVisit } from '../grid/layout.ts';
import { fitColumns } from '../grid/column-widths.ts';
import { drawColumns, drawLineTotals, drawNarrow, drawNumbers, drawPickerLabel, drawSheetRows, drawSheetView, editableDrawLineColumns, lineIdOfKey, lineKey, statusWord, type DrawShow } from './draws-sheet.ts';
import { drawColumnAmounts, drawJobSummary, lineFinish, lineLimitCell, sheetDraws } from './sheet-figures.ts';
import { createDraft, contingencyLedger, drawHelperRows, drawTotals } from './engine.ts';
import { syntheticDrawBook } from './fixtures.ts';
import type { DrawBook } from './model.ts';
import { buildDraftPacketPreview, groupLinesForPacket, reprintPacket } from './packet.ts';
import { paperCommands, workedDrawPaper } from '../../checks/draw-paper-fixture.ts';
import { jobMoney } from '../ui/job-facts.ts';

let sequence = 0;
function context(): CommandContext {
  sequence += 1;
  return { actor: { kind: 'person', label: 'Synthetic person' }, requestId: `req-${sequence}`, now: '2026-11-30T12:00:00.000Z', chargeId: `chg-${sequence}` };
}

function run(book: DrawBook, ...commands: (DrawCommand | { acceptedTaxRate: number })[]): DrawBook {
  return commands.reduce((current, command) => 'acceptedTaxRate' in command ? { ...current, taxRateBps: command.acceptedTaxRate } : applyDrawCommand(current, command, context()), book);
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
    { type: 'add_contingency_row', drawId: 'd1', row: { taxable: true, rowId: 'c1', description: 'Extra footing', amountCents: 20_000, attributedLineId: 'ln-foundation', costCode: null } },
  );
}

function sheetFor(book: DrawBook, editable = true) {
  const lines = groupLinesForPacket(book, drawHelperRows(book, 'd1')).flatMap((group) => group.lines);
  const draws = sheetDraws(book);
  const amounts = drawColumnAmounts(book, draws);
  return { lines, amounts, sheet: drawSheetRows(book, lines, draws, amounts, editable) };
}

test('Draws filter keeps grouped and attached row identities, bands, add rows and exact totals', () => {
  const base = syntheticDrawBook();
  const foundation = base.lines[0]!;
  Object.assign(foundation, { itemId: 'foundation', itemCode: '0310', itemName: 'Concrete package',
    group: { taxableGrossCents: foundation.approvedCents, children: [
      { lineId: 'pour', name: 'Slab pour', costCents: 20_000 }, { lineId: 'forms', name: 'Formwork', costCents: 30_000 },
    ] } });
  Object.assign(base.lines[2]!, { itemId: 'grading', itemCode: '0320', itemName: 'Excavation' });
  base.lines.push(...Array.from({ length: 7 }, (_, index) => ({ ...base.lines[4]!, lineId: `extra-${index}`, label: `Synthetic finish ${index}` })));
  base.lines.find((line) => line.lineId === 'ln-paint-b')!.done = true;
  const book = run(base,
    { type: 'create_draft', drawId: 'd1' }, { type: 'create_draft', drawId: 'd2' },
    { type: 'add_change_order', changeOrder: { changeOrderId: 'extra-gate', description: 'Install a side gate', amountCents: 10_000, taxable: true, attributedLineId: 'ln-foundation' } },
    { type: 'approve_change_order', changeOrderId: 'extra-gate', approvedBy: 'Synthetic Customer', approvedOn: '2026-11-30' },
    { type: 'add_contingency_row', drawId: 'd2', row: { rowId: 'c1', description: 'Hardware freight', amountCents: 2_000, taxable: true, attributedLineId: 'ln-foundation', costCode: null } },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-foundation', currentCents: 1_000_000 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 2_400_000 },
    { type: 'set_line_amount', drawId: 'd2', lineId: 'extra-gate', currentCents: 1_200 },
    { type: 'set_line_note', drawId: 'd1', lineId: 'ln-walls', note: 'Wait for inspection' },
  );
  const before = JSON.stringify(book);
  const packetBefore = JSON.stringify(buildDraftPacketPreview(book, 'd1'));
  const { sheet, amounts } = sheetFor(book);
  const figures = (rows: readonly (typeof sheet)[number][]) => rows.filter((row) => row.kind === 'total');
  const view = (filter = '', show: DrawShow = 'All', drawId = 'd1') => {
    const selected = drawId === 'd1' ? sheet : drawSheetRows(book, drawHelperRows(book, drawId), sheetDraws(book), amounts, true);
    const projection = drawSheetView(selected, book, drawId, amounts, filter, show);
    assert.deepEqual(figures(projection.sheet), figures(selected));
    assert.deepEqual(projection.sheet.filter((row) => row.kind === 'add' || row.kind === 'change-order-add').map(({ key }) => key), ['change-orders-add', 'contingency-add']);
    return projection;
  };
  const keys = (result: ReturnType<typeof view>) => result.sheet.filter((row) => row.kind === 'line' || row.kind === 'contingency').map(({ key }) => key);
  const gate = view('SIDE GATE');
  assert.deepEqual(keys(gate), ['line:ln-foundation', 'line:extra-gate']);
  assert.deepEqual([gate.shown, gate.total], [2, 14]);
  assert.deepEqual(gate.sheet.slice(0, 3).map(({ key }) => key), ['band:cat-site', 'line:ln-foundation', 'line:extra-gate']);
  assert.deepEqual(keys(view('CO 1')), keys(gate));
  assert.deepEqual(keys(view('fREIGHT')), ['line:ln-foundation', 'contingency:c1']);
  assert.deepEqual(keys(view('0310')), ['line:ln-foundation', 'line:extra-gate', 'contingency:c1']);
  assert.deepEqual(keys(view('slab pour')), keys(view('concrete package')));
  assert.deepEqual(keys(view('inspection')), ['line:ln-walls']);
  assert.deepEqual(keys(view('inspection', 'All', 'd2')), []);
  assert.ok(view('excavat').sheet.some(({ key }) => key === 'item-band:cat-site:grading'));
  assert.deepEqual(keys(view('Site work')), ['line:ln-foundation', 'line:extra-gate', 'contingency:c1', 'line:ln-grading']);
  assert.deepEqual(keys(view('', 'Billed on this Draw')), ['line:ln-foundation', 'line:ln-walls']);
  assert.deepEqual(keys(view('', 'Billed on this Draw', 'd2')), ['line:ln-foundation', 'line:extra-gate', 'contingency:c1']);
  assert.ok(!keys(view('', 'Left to bill')).includes('line:ln-walls'));
  assert.ok(keys(view('', 'Left to bill')).includes('line:ln-grading'));
  assert.deepEqual(keys(view('side gate', 'Left to bill')), ['line:ln-foundation', 'line:extra-gate']);
  assert.deepEqual(keys(view('', 'Closed')), ['line:ln-paint-b']);
  assert.deepEqual(keys(view('Side gate', 'Billed on this Draw')), []);
  assert.deepEqual(keys(view('Side gate', 'Billed on this Draw', 'd2')), keys(gate));
  assert.deepEqual(view().sheet, sheet);
  assert.equal(JSON.stringify(book), before);
  assert.equal(JSON.stringify(buildDraftPacketPreview(book, 'd1')), packetBefore);
});

const twoDrafts = run(fourTones(), { type: 'create_draft', drawId: 'd2' }).draws;
const fixedColumns = drawColumns(twoDrafts, twoDrafts[0]!, false);
const plusColumns = drawColumns(twoDrafts, twoDrafts[0]!, true);

test('item bands gather split lines at the first line, with code labels and plain legacy lines', () => {
  const book = fourTones();
  book.categories[0]!.code = '0300';
  const [foundation, walls, grading, paintA, paintB] = book.lines;
  Object.assign(foundation!, { itemId: 'site', itemCode: '0310', itemName: 'Site prep' });
  Object.assign(grading!, { itemId: 'site', itemCode: '0310', itemName: 'Site prep' });
  Object.assign(walls!, { itemId: 'walls', itemCode: '0320', itemName: walls!.label });
  Object.assign(paintA!, { itemId: 'paint', itemCode: '', itemName: paintA!.label });
  const otherSiteLine = { ...paintB!, lineId: 'ln-survey', categoryId: foundation!.categoryId, label: 'Survey' };
  const layoutOnly = { ...paintB!, lineId: 'ln-layout', label: 'Layout notes', itemId: 'layout', itemName: 'Layout' };
  // The category and the item are both split. The ungrouped Survey follows both Site prep lines.
  book.lines.splice(2, 0, otherSiteLine);
  book.lines.push(layoutOnly);
  const { sheet } = sheetFor(book);
  assert.deepEqual(sheet.slice(0, 14).map((row) => row.kind === 'band' ? [row.className, row.name] : row.key), [
    ['row-band-category', '0300 — Site work'],
    ['row-band-sub', '0310 — Site prep'],
    'line:ln-foundation', 'contingency:c1', 'line:ln-grading', 'line:ln-survey',
    ['row-band-category', 'Framing'],
    ['row-band-sub', `0320 — ${walls!.label}`],
    'line:ln-walls',
    ['row-band-category', 'Finishes'],
    'line:ln-paint-a', 'line:ln-paint-b',
    ['row-band-sub', 'Layout'], 'line:ln-layout',
  ]);
  assert.ok(sheet.some((row) => row.key === 'contingency:c1'));
});

test('Draws sheet: Draw columns before the helper, no sorting, and the selected Draw on the right on a phone', () => {
  assert.deepEqual(fixedColumns.map((column) => column.key), ['item', 'approved', 'draw:d1', 'draw:d2', 'prior', 'percent', 'note', 'left', 'final', 'difference', 'done', 'suggested', 'status']);
  assert.deepEqual(fixedColumns.map((column) => column.title), ['Estimate line', 'Approved', 'Draw 1', 'Draft', 'Prior', '%', 'Note', 'Left', 'Final', 'Difference', 'Done', 'Suggested', 'Status']);
  assert.ok(fixedColumns.every((column) => column.sortable === false), 'a banded sheet keeps the document order');
  assert.deepEqual(drawNarrow('d1'), { main: 'item', side: 'draw:d1', sideWidth: 156 });
  assert.deepEqual(drawNarrow('d2'), { main: 'item', side: 'draw:d2', sideWidth: 156 });
  for (const draw of twoDrafts) {
    const phone = drawColumns(twoDrafts, draw, false, undefined, true);
    assert.deepEqual(phone.map((column) => column.key), [drawNarrow(draw.drawId).main, drawNarrow(draw.drawId).side], 'the phone menu has no other Draw to reveal');
  }
  assert.equal(fixedColumns[0]?.pin, 'left');
  assert.equal(fixedColumns.find((column) => column.key === 'prior')?.hidden, true);
  assert.equal(fixedColumns.find((column) => column.key === 'suggested')?.className, 'col-rule-before');
  assert.equal(fixedColumns.filter((column) => !column.hidden).reduce((sum, column) => sum + column.width, 0), 1348);
  assert.equal(fixedColumns.find((column) => column.key === 'note')?.width, 160);
  assert.deepEqual(plusColumns.slice(2, 5).map((column) => column.key), ['draw:d1', 'draw:d2', 'note']);
  for (const key of ['approved', 'prior', 'draw:d1', 'draw:d2', 'left', 'final', 'difference']) assert.equal(fixedColumns.find((column) => column.key === key)?.width, key === 'draw:d1' ? 112 : 100, key);
});

test('the picker uses the same display numbers as the sheet without showing storage IDs', () => {
  const book = run(fourTones(), { type: 'issue_draw', drawId: 'd1' }, { type: 'create_draft', drawId: 'd2' });
  const numbers = drawNumbers(book.draws);
  assert.deepEqual(book.draws.map((draw) => drawPickerLabel(draw, numbers.get(draw.drawId)!)), ['Draw 1, issued', 'Draw 2, draft']);
  assert.deepEqual(drawColumns(book.draws, book.draws[1]!, false).slice(2, 4).map(({ title, subtitle }) => [title, subtitle]),
    [['Draw 1', 'Issued'], ['Draw 2', 'Draft']]);
});

test('Draws sizing keeps the name floor and all required columns with one or six issued Draws', () => {
  let one = run(fourTones(), { type: 'issue_draw', drawId: 'd1' });
  const few = run(one, { type: 'create_draft', drawId: 'd2' });
  for (let number = 2; number <= 6; number++) {
    const drawId = `d${number}`;
    one = run(one, { type: 'create_draft', drawId }, { type: 'set_line_amount', drawId, lineId: 'ln-foundation', currentCents: 1 },
      { type: 'issue_draw', drawId });
  }

  const cases = [
    [1681, false, [613, true, 0], [385, false, 0]],
    [1681, true, [813, true, 0], [425, true, 0]],
    [1361, false, [293, true, 0], [280, false, 215]],
    [1361, true, [493, true, 0], [280, false, 15]],
    [1201, false, [293, false, 0], [280, false, 375]],
    [1201, true, [333, true, 0], [280, false, 175]],
    [881, false, [280, false, 307], [280, false, 695]],
    [881, true, [280, false, 107], [280, false, 495]],
  ] as const;
  for (const [room, beside, expectedFew, expectedSix] of cases) {
    for (const [book, expected] of [[few, expectedFew], [one, expectedSix]] as const) {
      for (const costPlus of [false, true]) {
        const columns = drawColumns(book.draws, book.draws.at(-1)!, costPlus);
        const plan = fitColumns(columns, room, [], 1440, new Map(), beside);
        const visible = plan.columns.filter(({ key }) => !plan.hidden.has(key));
        const [, note] = expected;
        assert.equal(visible[0]?.pin, 'left');
        assert.ok(visible[0]!.width >= 280);
        assert.deepEqual(visible.filter(({ key }) => key !== 'item').map(({ key, width }) => [key, width]),
          columns.filter(({ key }) => key !== 'item' && key !== 'prior' && (key !== 'note' || (costPlus ? !plan.hidden.has(key) : note)) &&
            (!beside || (key !== 'suggested' && key !== 'status'))).map(({ key, width }) => [key, width]));
        if (!costPlus) assert.deepEqual([visible[0]?.width, !plan.hidden.has('note'),
          Math.max(0, visible.reduce((sum, { width }) => sum + width, 0) - room)], expected, `${book.draws.length} Draws at ${room}, beside=${beside}`);
      }
    }
  }
  for (const draw of few.draws) {
    const phone = drawColumns(few.draws, draw, false, undefined, true);
    assert.equal(phone[0]?.grow, undefined, 'the phone still uses the two-column layout');
    assert.equal(phone[0]?.minWidth, undefined, 'the desktop floor does not squeeze the phone amount');
  }
});

test('a saved view places a new draft after the existing Draw columns at its fitted width', () => {
  const storage = new Map<string, string>();
  const visit = () => createLayoutVisit(() => ({
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => void storage.set(key, value),
    removeItem: (key) => void storage.delete(key),
  }));
  const original = visit()('draws:test-job', 'wide', fixedColumns, 1040, drawNarrow('d2'));
  original.save({ columns: fixedColumns.filter((column) => column.key !== 'note').map((column) => column.key === 'draw:d2' ? { ...column, width: 112 } : column) });
  assert.equal(original.saveView(), true);
  const book = createDraft({ ...syntheticDrawBook(), draws: twoDrafts }, 'd3');
  const nextColumns = drawColumns(book.draws, book.draws[2]!, false);
  const reopened = visit()('draws:test-job', 'wide', nextColumns, 1040, drawNarrow('d3'));
  const next = reopened.load();
  assert.deepEqual(next?.columns.slice(2, 5), [
    { key: 'draw:d1', width: 112 }, { key: 'draw:d2', width: 112 }, { key: 'draw:d3' },
  ]);
  assert.equal(reopened.autoWidths(1040, 1440).get('draw:d3'), 112);
  const percent = next!.columns.findIndex((column) => column.key === 'percent');
  assert.deepEqual(next?.columns[percent + 1], { key: 'note', width: 160 });
  const phone = visit()('draws:test-job', 'narrow', nextColumns, 360, drawNarrow('d3'));
  assert.equal(phone.load(), null);
});

test('Draws sheet: tinted category rows, lines total, Change orders controls and the Contingency rows', () => {
  const { sheet } = sheetFor(fourTones());
  assert.deepEqual(sheet.map((row) => [row.key, row.className]), [
    ['band:cat-site', 'row-band-category'],
    ['line:ln-foundation', 'draws-line tone-green'],
    ['contingency:c1', 'draws-contingency-row'],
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
    ['contingency-add', 'draws-contingency-add'],
    ['whole-job', 'row-total'],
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
  const { lines, amounts, sheet } = sheetFor(book);
  const total = sheet.find((row) => row.key === 'total');
  assert.ok(total && total.kind === 'total');
  assert.equal(total.label, 'Lines total', 'a Fixed-Price-only job keeps Lines total');
  assert.deepEqual(total.totals, drawLineTotals(lines, amounts));
  assert.equal(total.totals.amounts.d1, drawTotals(book, 'd1').fixedPriceCents);
  assert.equal(total.totals.amounts.d1, 150_000 + 1_100_000 + 100_000 + 125_000);
  assert.equal(total.totals.approvedCents, 1_000_000 + 2_400_000 + 300_000 + 450_000 + 150_000);
  assert.equal(total.totals.leftCents, total.totals.approvedCents - total.totals.priorCents! - total.totals.amounts.d1!);
});

test('Draws sheet: a finished line is closed, and an issued Draw has no add row', () => {
  const closed = fourTones();
  closed.lines.find((line) => line.lineId === 'ln-paint-b')!.done = true;
  const { sheet } = sheetFor(closed);
  assert.equal(sheet.find((row) => row.key === 'line:ln-paint-b')?.className, 'draws-line is-closed');
  const locked = sheetFor(closed, false).sheet;
  assert.equal(locked.at(-2)?.key, 'band:contingency', 'the Contingency footer band stays when the charge is shown above');
  assert.equal(locked[locked.findIndex((row) => row.key === 'line:ln-foundation') + 1]?.key, 'contingency:c1');
  assert.equal(locked.at(-1)?.key, 'whole-job');
  assert.ok(locked.every((row) => row.kind !== 'add' && row.kind !== 'change-order-add'), 'no add row once the Draw cannot change');
});

test('Cost-Plus sheet figures use the recorded basis after pricing and the estimate before pricing', () => {
  const book = syntheticDrawBook();
  const foundation = book.lines[0]!;
  Object.assign(foundation, { pricing: 'cost_plus', markupBps: 1000, manualCostCents: 5 });
  const mixed = run(book, { type: 'create_draft', drawId: 'd1' },
    { type: 'set_line_amount', drawId: 'd1', lineId: foundation.lineId, currentCents: 6 });
  const { lines, amounts, sheet } = sheetFor(mixed);
  const row = lines.find((line) => line.lineId === foundation.lineId)!;
  assert.equal(row.acceptedCents, foundation.approvedCents);
  assert.equal(row.approvedCents, 6);
  assert.equal(lineLimitCell(row, false), 0);
  assert.equal(lineLimitCell(row, true), 0);
  assert.equal(sheet[sheet.findIndex((item) => item.key === 'band:cat-site') + 1]?.key, lineKey(foundation.lineId));
  const mixedTotal = sheet.find((item) => item.key === 'total');
  assert.ok(mixedTotal?.kind === 'total');
  assert.equal(mixedTotal.label, 'Fixed-price total', 'Cost-Plus lines sit above this row and are not in its sum');
  assert.deepEqual(mixedTotal.totals, drawLineTotals(lines.filter((line) => line.pricing !== 'cost_plus'), amounts));
  assert.deepEqual(row.status, { label: 'At target', tone: 'gray' });
  assert.deepEqual(plusColumns.map((column) => column.title), ['Estimate line', 'Approved', 'Draw 1', 'Draft', 'Note', 'Prior', 'Left', 'Final', 'Difference', 'Done', 'Suggested', 'Status']);

  mixed.pricing = 'cost_plus';
  for (const item of mixed.lines) item.pricing = 'cost_plus';
  const whole = sheetFor(mixed);
  const missing = whole.lines.find((line) => line.lineId === 'ln-paint-b')!;
  assert.equal(missing.unusedAllowanceCents, 0);
  assert.equal(lineLimitCell(missing, false), missing.acceptedCents);
  assert.equal(lineLimitCell(missing, true), missing.acceptedCents);
  const wholeTotal = whole.sheet.find((item) => item.key === 'total');
  assert.ok(wholeTotal?.kind === 'total');
  assert.equal(wholeTotal.label, 'Lines total', 'a job whose every line is Cost-Plus keeps Lines total');
  assert.equal(wholeTotal.totals.billableCents, 3_300_000);
  const jobTotal = whole.sheet.at(-1);
  assert.ok(jobTotal?.kind === 'total' && jobTotal.key === 'whole-job');
  assert.equal(jobTotal.totals.leftCents, 3_800_000, 'the estimate and funded Contingency contribute before costs are recorded');
});

test('an attributed approved order sits under its line and an unlinked draft stays in the Change orders band', () => {
  const book = run(
    fourTones(),
    { type: 'add_change_order', changeOrder: { taxable: true, changeOrderId: 'co-draft', description: 'Extra panel', amountCents: 2_000 } },
    { type: 'add_change_order', changeOrder: { taxable: true, changeOrderId: 'co-approved', description: 'Add a side door', amountCents: 10_000, attributedLineId: 'ln-foundation' } },
    { type: 'approve_change_order', changeOrderId: 'co-approved', approvedBy: 'Synthetic Customer', approvedOn: '2026-11-30' },
    { type: 'create_draft', drawId: 'earlier' },
    { type: 'set_line_amount', drawId: 'earlier', lineId: 'co-approved', currentCents: 3_000 },
    { acceptedTaxRate: 0 },
    { type: 'issue_draw', drawId: 'earlier' },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'co-approved', currentCents: 2_000 },
  );
  const { sheet } = sheetFor(book);
  assert.deepEqual(sheet.slice(0, 5).map((row) => row.key), [
    'band:cat-site', 'line:ln-foundation', 'line:co-approved', 'contingency:c1', 'line:ln-grading',
  ]);
  assert.deepEqual(sheet.slice(10).map((row) => row.key), [
    'total', 'band:change-orders', 'line:co-draft', 'change-orders-add',
    'change-orders-total', 'band:contingency', 'contingency-add', 'whole-job',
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
  assert.equal(ordersTotal.label, 'Change orders total (1 shown under their lines)');
  assert.deepEqual(ordersTotal.totals, { approvedCents: 10_000, priorCents: 3_000, amounts: { earlier: 3_000, d1: 2_000 }, leftCents: 5_000, finalCents: 10_000, differenceCents: 0 });
  const linesTotal = sheet.find((row) => row.key === 'total');
  assert.ok(linesTotal?.kind === 'total');
  assert.deepEqual(linesTotal.totals, { approvedCents: 4_300_000, priorCents: 0, amounts: { earlier: 0, d1: 1_475_000 }, leftCents: 2_825_000, finalCents: 4_300_000, differenceCents: 0 });
  assert.deepEqual(drawTotals(book, 'd1').charges, [
    { kind: 'fixed-price', amountCents: 1_475_000 },
    { kind: 'change-orders', amountCents: 2_000 },
    { kind: 'contingency', amountCents: 20_000 },
  ]);
});

test('attributed rows follow the visible parent in order and leave each Draw total identical to an unlinked book', () => {
  const base = fourTones();
  Object.assign(base.lines[0]!, { itemId: 'footing', itemCode: '0310', itemName: 'Footing' });
  const addOrder = (changeOrderId: string, attributedLineId?: string): DrawCommand => ({
    type: 'add_change_order', changeOrder: { taxable: true, changeOrderId, description: changeOrderId, amountCents: 10_001, attributedLineId },
  });
  const approve = (changeOrderId: string): DrawCommand => ({
    type: 'approve_change_order', changeOrderId, approvedBy: 'Synthetic Customer', approvedOn: '2026-11-30',
  });
  const book = run(base,
    addOrder('co-second', 'ln-foundation'), addOrder('co-first', 'ln-foundation'),
    approve('co-first'), approve('co-second'),
    addOrder('co-draft-z', 'ln-foundation'), addOrder('co-draft-a', 'ln-foundation'),
    addOrder('co-void', 'ln-foundation'), approve('co-void'),
    { type: 'void_change_order', changeOrderId: 'co-void', reason: 'Scope removed' },
    addOrder('co-unlinked'), approve('co-unlinked'),
    { type: 'create_draft', drawId: 'd2' },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'co-first', currentCents: 1234 },
    { type: 'set_line_amount', drawId: 'd2', lineId: 'co-second', currentCents: 4321 },
    { type: 'add_contingency_row', drawId: 'd2', row: { taxable: true, rowId: 'c2', description: 'Extra fasteners', amountCents: 2543, attributedLineId: 'ln-foundation', costCode: null } },
    { type: 'add_contingency_row', drawId: 'd2', row: { taxable: true, rowId: 'nested', description: 'Hardware freight', amountCents: 378, attributedLineId: 'co-second', costCode: null } },
    { type: 'add_contingency_row', drawId: 'd2', row: { taxable: true, rowId: 'unlinked', description: 'Disposal', amountCents: 819, attributedLineId: null, costCode: '0900' } },
  );
  const { sheet, lines, amounts } = sheetFor(book);
  const keys = sheet.map(({ key }) => key);
  assert.deepEqual(keys.slice(1, 11), [
    'item-band:cat-site:footing', 'line:ln-foundation', 'line:co-first', 'line:co-second', 'contingency:nested',
    'line:co-draft-z', 'line:co-draft-a', 'contingency:c1', 'contingency:c2', 'line:ln-grading',
  ]);
  assert.ok(sheet.slice(3, 10).every((row) => 'indented' in row && row.indented));
  assert.ok(!keys.includes('line:co-void'));
  assert.deepEqual(keys.slice(keys.indexOf('band:change-orders')), [
    'band:change-orders', 'line:co-unlinked', 'change-orders-add', 'change-orders-total',
    'band:contingency', 'contingency:unlinked', 'contingency-add', 'whole-job',
  ]);
  assert.equal(new Set(keys).size, keys.length);

  const unlinked = structuredClone(book);
  for (const order of unlinked.changeOrders!) order.attributedLineId = null;
  for (const draw of unlinked.draws) for (const charge of draw.contingencyRows) charge.attributedLineId = null;
  const flat = sheetFor(unlinked);
  assert.ok(flat.sheet.every((row) => !('indented' in row) || !row.indented));
  const figures = (rows: typeof sheet) => rows.filter((row) => row.kind === 'total').map(({ key, totals }) => [key, totals]);
  assert.deepEqual(figures(sheet), figures(flat.sheet));
  assert.deepEqual(amounts, flat.amounts);
  assert.deepEqual(contingencyLedger(book), contingencyLedger(unlinked));
  const foundation = (rows: typeof lines) => rows.find((row) => row.lineId === 'ln-foundation')!;
  assert.deepEqual(foundation(lines), foundation(flat.lines));
  assert.deepEqual(lineFinish(foundation(lines)), lineFinish(foundation(flat.lines)));

  const visible = lines.filter((line) => line.lineId !== 'ln-foundation');
  const rendered = (source: DrawBook) => drawSheetRows(source, visible, sheetDraws(source), amounts, true).map(({ key }) => key);
  const filtered = rendered(book);
  const removed = rendered({ ...book, lines: book.lines.filter((line) => line.lineId !== 'ln-foundation') });
  assert.deepEqual(filtered, removed);
  assert.deepEqual(filtered.slice(filtered.indexOf('band:change-orders')), [
    'band:change-orders', 'line:co-first', 'line:co-second', 'contingency:nested', 'line:co-unlinked', 'line:co-draft-z',
    'line:co-draft-a', 'change-orders-add', 'change-orders-total', 'band:contingency', 'contingency:c1', 'contingency:c2',
    'contingency:unlinked', 'contingency-add', 'whole-job',
  ]);

  // The renderer follows saved links to a CO row even though the existing CO editor cannot create that link.
  const nestedOrder = structuredClone(book);
  nestedOrder.changeOrders!.find((order) => order.changeOrderId === 'co-draft-z')!.attributedLineId = 'co-second';
  const nestedKeys = sheetFor(nestedOrder).sheet.map(({ key }) => key);
  assert.deepEqual(nestedKeys.slice(4, 7), ['line:co-second', 'line:co-draft-z', 'contingency:nested']);
});

test('the subtotal counts two placed orders and stays plain for two unlinked orders', () => {
  const base = run(fourTones(),
    { type: 'add_change_order', changeOrder: { taxable: true, changeOrderId: 'co-a', description: 'Trim', amountCents: 1111 } },
    { type: 'add_change_order', changeOrder: { taxable: true, changeOrderId: 'co-b', description: 'Panel', amountCents: 2222 } },
  );
  const total = (book: DrawBook) => sheetFor(book, false).sheet.find((row) => row.kind === 'total' && row.key === 'change-orders-total');
  const book = run(base, ...['co-a', 'co-b'].map((changeOrderId): DrawCommand => ({
    type: 'approve_change_order', changeOrderId, approvedBy: 'Synthetic Customer', approvedOn: '2026-11-30',
  })));
  const flat = sheetFor(book, false).sheet;
  assert.deepEqual(flat.slice(flat.findIndex((row) => row.key === 'band:change-orders') + 1).slice(0, 2).map((row) => row.key), ['line:co-a', 'line:co-b']);
  const plain = total(book);
  assert.ok(plain?.kind === 'total');
  assert.equal(plain.label, 'Change orders total');
  for (const order of book.changeOrders!) order.attributedLineId = 'ln-foundation';
  const placed = total(book);
  assert.ok(placed?.kind === 'total');
  assert.equal(placed.label, 'Change orders total (2 shown under their lines)');
  assert.deepEqual(placed.totals, plain.totals);
});

test('every Draw column agrees with its packet and the whole-job row includes attributed charges once', () => {
  const base = syntheticDrawBook();
  Object.assign(base.lines[0]!, { pricing: 'cost_plus', manualCostCents: 1_500_000 });
  const booked = run(
    base,
    { type: 'add_change_order', changeOrder: { taxable: true, changeOrderId: 'co-1', description: 'Synthetic added scope', amountCents: 10_000, attributedLineId: 'ln-foundation' } },
    { type: 'approve_change_order', changeOrderId: 'co-1', approvedBy: 'Synthetic Customer', approvedOn: '2026-11-30' },
    { type: 'create_draft', drawId: 'earlier' },
    { acceptedTaxRate: 800 },
    { type: 'set_line_amount', drawId: 'earlier', lineId: 'ln-foundation', currentCents: 1_200_000 },
    { type: 'set_line_amount', drawId: 'earlier', lineId: 'co-1', currentCents: 2_000 },
    { type: 'add_contingency_row', drawId: 'earlier', row: { taxable: true, rowId: 'c1', description: 'Extra footing', amountCents: 20_000, attributedLineId: 'ln-foundation', costCode: null } },
    { type: 'issue_draw', drawId: 'earlier' },
    { type: 'create_draft', drawId: 'second' },
    { acceptedTaxRate: 800 },
    { type: 'set_line_amount', drawId: 'second', lineId: 'ln-walls', currentCents: 81_000 },
    { type: 'issue_draw', drawId: 'second' },
    { type: 'create_draft', drawId: 'd1' },
    { acceptedTaxRate: 800 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 119_000 },
    { type: 'add_contingency_row', drawId: 'd1', row: { taxable: true, rowId: 'c2', description: 'Other footing', amountCents: 8_000, attributedLineId: 'ln-foundation', costCode: null } },
    { type: 'mark_draw_final', drawId: 'd1', final: true },
  );
  const { amounts, lines, sheet } = sheetFor(booked);
  const total = sheet.at(-1);
  assert.ok(total?.kind === 'total' && total.key === 'whole-job');
  assert.deepEqual(drawJobSummary(booked), { contractCents: 5_610_000, billedCents: 1_303_000, leftCents: 4_307_000 });
  const { amounts: columnTotals, ...jobFigures } = total.totals;
  assert.deepEqual(jobFigures, {
    approvedCents: 5_610_000, finalCents: 5_610_000, differenceCents: 0, leftCents: 4_180_000,
  });
  const foundation = lines.find((line) => line.lineId === 'ln-foundation')!;
  assert.equal(foundation.ceilingCents, 1_800_000, 'the cost retained its counted 0% tax price');
  assert.deepEqual(lineFinish(foundation), { finalCents: 1_800_000, differenceCents: 0 });
  assert.deepEqual(lineFinish(lines.find((line) => line.lineId === 'co-1')!), { finalCents: 10_000, differenceCents: 0 });
  assert.deepEqual(lineFinish(lines.find((line) => line.lineId === 'ln-walls')!), { finalCents: 2_400_000, differenceCents: 0 });
  const charges = sheet.filter((row) => row.kind === 'contingency');
  assert.deepEqual(charges.map(({ drawId, key, row }) => [drawId, key, row.amountCents]), [['earlier', 'contingency:c1', 20_000], ['d1', 'contingency:c2', 8_000]]);

  for (const draw of booked.draws) {
    const packet = draw.status === 'issued' ? reprintPacket(booked, draw.drawId) : buildDraftPacketPreview(booked, draw.drawId);
    assert.equal(columnTotals[draw.drawId], drawTotals(booked, draw.drawId).grossCents);
    assert.equal(columnTotals[draw.drawId], packet.totals.customerChargeCents);
    const column = amounts.get(draw.drawId)!;
    for (const line of packet.groups.flatMap((group) => group.lines)) assert.equal(column.lines.get(line.lineId) ?? 0, line.currentCents);
    if (packet.schema === 'draw-packet/v2') {
      for (const line of packet.costPlus ?? []) assert.equal(column.lines.get(line.lineId) ?? 0, line.currentCents);
      for (const order of packet.changeOrders) assert.equal(column.lines.get(order.changeOrderId) ?? 0, order.currentCents);
    }
    assert.deepEqual(charges.filter(({ drawId }) => drawId === draw.drawId).map(({ row }) => row.amountCents), packet.contingency.rows.map((row) => row.amountCents));
  }
  assert.deepEqual(columnTotals, { earlier: 1_222_000, second: 81_000, d1: 127_000 });

  const [earlier, second, draft] = booked.draws;
  assert.deepEqual(editableDrawLineColumns(earlier!, false), []);
  assert.deepEqual(editableDrawLineColumns(draft!, false), ['draw:d1', 'percent', 'note']);
  assert.deepEqual(editableDrawLineColumns(draft!, true), ['draw:d1', 'note']);
  const invoices = { second: { number: 'INV-0002', status: 'void' as const, invoiceId: 'synthetic', replacedByNumber: null } };
  const columns = drawColumns(sheetDraws(booked), earlier!, false, invoices);
  assert.deepEqual(columns.filter((column) => column.key.startsWith('draw:')).map(({ key, title, subtitle }) => [key, title, subtitle]), [
    ['draw:earlier', 'Draw 1', 'Issued'], ['draw:second', 'Draw 2', 'Void · INV-0002'], ['draw:d1', 'Draw 3', 'Final · Draft'],
  ]);
  assert.match(columns.find((column) => column.key === 'draw:earlier')!.className!, /is-selected-draw/);
  assert.match(columns.find((column) => column.key === 'draw:second')!.className!, /is-later-draw/);
  const reopened = { ...second!, issue: null, status: 'draft' as const, priorIssues: [{ invoiceId: 'synthetic', drawNumber: 2, issueDate: '2026-11-30', requestId: 'synthetic' }] };
  assert.deepEqual(sheetDraws({ ...booked, draws: [draft!, reopened, earlier!] }).map((draw) => draw.drawId), ['earlier', 'second', 'd1']);

  const edited = run(booked, { type: 'rename_line', lineId: 'ln-foundation', label: 'Synthetic renamed line' },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 101_000 });
  assert.deepEqual(sheetFor(edited).amounts.get('earlier'), amounts.get('earlier'));
  assert.deepEqual(reprintPacket(edited, 'earlier'), reprintPacket(booked, 'earlier'));
});

test('the two headers, whole-job row and packet cover have one Contract before and after Cost-Plus pricing', () => {
  const { beforeCosts } = workedDrawPaper();
  const draft = paperCommands(beforeCosts, [{ type: 'create_draft', drawId: 'd1' }]);
  for (const [book, expected] of [[draft, 27_800], [paperCommands(draft, [
    { type: 'set_manual_cost', lineId: 'cost-entry', manualCostCents: 1002 },
  ]), 24_296]] as const) {
    const total = sheetFor(book).sheet.at(-1);
    const job = jobMoney({ jobId: book.jobId, siteLabel: book.jobLabel, customerName: book.customerLabel,
      customerPhone: '', draft: null, templateId: 'test', documents: [] },
    { kind: 'accepted', source: 'server', state: { book, revision: 1, invoices: {} } }, null);
    const packet = buildDraftPacketPreview(book, 'd1');
    assert.ok(total?.kind === 'total' && total.key === 'whole-job' && job.kind === 'contract');
    assert.equal(drawJobSummary(book).contractCents, expected);
    assert.equal(total.totals.approvedCents, expected);
    assert.equal(job.summary?.contractCents, expected);
    assert.equal(packet.paper?.cover.approvedCents, expected);
  }
});

test('picker marks a Final draft and retains the frozen Final mark after issue', () => {
  assert.equal(drawPickerLabel({ status: 'draft', final: true } as Parameters<typeof drawPickerLabel>[0], 3), 'Draw 3, draft, Final');
  assert.equal(drawPickerLabel({
    status: 'issued', final: false, issue: { snapshot: { final: true } },
  } as Parameters<typeof drawPickerLabel>[0], 3), 'Draw 3, issued, Final');
});

test('only the earliest draft gets the next displayed number and another draft can take it on issue', () => {
  const issued = run(fourTones(),
    { type: 'issue_draw', drawId: 'd1' },
    { type: 'create_draft', drawId: 'd2' },
    { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-foundation', currentCents: 1 },
    { type: 'issue_draw', drawId: 'd2' },
    { type: 'create_draft', drawId: 'early' },
  );
  assert.equal(drawNumbers(sheetDraws(issued)).get('early'), 3);
  const book = run(issued,
    { type: 'create_draft', drawId: 'late' },
    { type: 'set_line_amount', drawId: 'late', lineId: 'ln-foundation', currentCents: 1 },
  );
  const draws = sheetDraws(book);
  const numbers = drawNumbers(draws);
  assert.equal(numbers.get('early'), 3);
  assert.equal(numbers.get('late'), undefined);
  assert.equal(drawPickerLabel(draws[3], numbers.get('late'), undefined, 3), 'Draft after Draw 3');
  const headings = drawColumns(draws, draws[3], false).filter((column) => column.key.startsWith('draw:'));
  assert.deepEqual(headings.map((column) => column.title), ['Draw 1', 'Draw 2', 'Draw 3', 'Draft']);
  assert.equal(headings[3].subtitle, 'after Draw 3');
  assert.equal(buildDraftPacketPreview(book, 'late').drawNumber, 3);
  const after = run(book, { type: 'issue_draw', drawId: 'late' });
  assert.equal(after.draws.find(({ drawId }) => drawId === 'late')?.issue?.drawNumber, 3);
  assert.equal(drawNumbers(sheetDraws(after)).get('early'), 4);
});
