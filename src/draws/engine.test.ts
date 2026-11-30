import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDrawCommand, parseDrawCommand, type CommandContext, type DrawCommand } from './commands.ts';
import {
  contingencyLedger,
  drawHelperRow,
  drawTotals,
  issueBlockers,
  percentCompleteSuggestionCents,
  priorBilledCents,
  profitStatus,
} from './engine.ts';
import { syntheticDrawBook } from './fixtures.ts';
import { DrawsError, formatMoney, formatRate, parseMoney, parsePercent, type DrawBook } from './model.ts';

let sequence = 0;
function context(): CommandContext {
  sequence += 1;
  return {
    actor: { kind: 'person', id: 'person-synthetic' },
    requestId: `req-${sequence}`,
    now: '2026-11-30T12:00:00.000Z',
    chargeId: `chg-${sequence}`,
  };
}

function run(book: DrawBook, ...commands: DrawCommand[]): DrawBook {
  return commands.reduce((current, command) => applyDrawCommand(current, command, context()), book);
}

function rejects(fn: () => unknown, code: string) {
  assert.throws(fn, (error: unknown) => error instanceof DrawsError && error.code === code);
}

test('$10,000 fixed-price line billed $8,000 then $2,000 reaches its ceiling exactly', () => {
  let book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-foundation', currentCents: 800_000 },
    { type: 'issue_draw', drawId: 'd1' },
  );
  assert.equal(priorBilledCents(book, 'ln-foundation'), 800_000);
  book = run(
    book,
    { type: 'create_draft', drawId: 'd2' },
    { type: 'set_tax_rate', drawId: 'd2', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-foundation', currentCents: 200_000 },
  );
  const row = drawHelperRow(book, 'd2', 'ln-foundation');
  assert.equal(row.priorBilledCents, 800_000);
  assert.equal(row.actualDrawCents, 200_000);
  assert.equal(row.unusedAllowanceCents, 0);
  book = run(book, { type: 'issue_draw', drawId: 'd2' });
  assert.equal(priorBilledCents(book, 'ln-foundation'), 1_000_000);
  assert.equal(book.lines.find((line) => line.lineId === 'ln-foundation')?.approvedCents, 1_000_000);
});

test('a 1-cent breach of a fixed-price line is refused in the draft and at issue', () => {
  const book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-foundation', currentCents: 800_000 },
    { type: 'issue_draw', drawId: 'd1' },
    { type: 'create_draft', drawId: 'd2' },
  );
  rejects(() => run(book, { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-foundation', currentCents: 200_001 }), 'line_ceiling_exceeded');
  rejects(() => run(syntheticDrawBook(), { type: 'create_draft', drawId: 'x' }, { type: 'set_line_amount', drawId: 'x', lineId: 'ln-foundation', currentCents: 1_000_001 }), 'line_ceiling_exceeded');

  // Two drafts that each fit alone cannot both issue: the second is re-checked against the first.
  let racing = run(
    book,
    { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-foundation', currentCents: 200_000 },
    { type: 'set_tax_rate', drawId: 'd2', taxRateBps: 0 },
    { type: 'create_draft', drawId: 'd3' },
    { type: 'set_tax_rate', drawId: 'd3', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'd3', lineId: 'ln-foundation', currentCents: 1 },
  );
  racing = run(racing, { type: 'issue_draw', drawId: 'd2' });
  assert.deepEqual(issueBlockers(racing, 'd3'), ['line_ceiling_exceeded']);
  rejects(() => run(racing, { type: 'issue_draw', drawId: 'd3' }), 'line_ceiling_exceeded');
});

test('percent complete suggests approved × percent − prior, and $0 leaves the line untouched', () => {
  assert.equal(percentCompleteSuggestionCents(1_000_000, 6250, 0), 625_000);
  assert.equal(percentCompleteSuggestionCents(1_000_000, 6250, 500_000), 125_000);
  assert.equal(percentCompleteSuggestionCents(1_000_000, 4000, 500_000), 0);
  rejects(() => percentCompleteSuggestionCents(1_000_000, 10_001, 0), 'percent_out_of_range');

  const before = syntheticDrawBook();
  const book = run(
    before,
    { type: 'create_draft', drawId: 'd1' },
    { type: 'apply_percent_complete', drawId: 'd1', lineId: 'ln-walls', percentCompleteBps: 2500 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-grading', currentCents: 0 },
  );
  const walls = drawHelperRow(book, 'd1', 'ln-walls');
  assert.equal(walls.actualDrawCents, 600_000);
  assert.equal(walls.percentCompleteBps, 2500);
  const grading = drawHelperRow(book, 'd1', 'ln-grading');
  assert.equal(grading.actualDrawCents, 0);
  assert.equal(grading.approvedCents, 300_000);
  assert.equal(grading.priorBilledCents, 0);
  assert.equal(grading.unusedAllowanceCents, 300_000);
  assert.deepEqual(before, syntheticDrawBook(), 'commands never mutate their input');
});

test('a line marked done keeps its approved amount, prior billing and unused allowance', () => {
  let book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-grading', currentCents: 250_000 },
    { type: 'issue_draw', drawId: 'd1' },
    { type: 'mark_line_done', lineId: 'ln-grading', done: true },
    { type: 'create_draft', drawId: 'd2' },
  );
  const row = drawHelperRow(book, 'd2', 'ln-grading');
  assert.equal(row.done, true);
  assert.equal(row.approvedCents, 300_000);
  assert.equal(row.priorBilledCents, 250_000);
  assert.equal(row.unusedAllowanceCents, 50_000);
  assert.equal(contingencyLedger(book).fundedCents, 500_000, 'unused allowance is not moved into Contingency');
  book = run(book, { type: 'mark_line_done', lineId: 'ln-grading', done: false });
  assert.equal(drawHelperRow(book, 'd2', 'ln-grading').unusedAllowanceCents, 50_000);
});

test('$1,200 Contingency overage against a $5,000 pool leaves $3,800 and preserves the fixed-price line', () => {
  let book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-foundation', currentCents: 800_000 },
    { type: 'issue_draw', drawId: 'd1' },
    { type: 'create_draft', drawId: 'd2' },
    { type: 'set_tax_rate', drawId: 'd2', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-foundation', currentCents: 200_000 },
    {
      type: 'add_contingency_row',
      drawId: 'd2',
      row: { rowId: 'c1', description: 'Extra footing depth', amountCents: 120_000, attributedLineId: 'ln-foundation', costCode: '03-100' },
    },
  );
  assert.equal(contingencyLedger(book).remainingCents, 380_000, 'a draft row reserves pool money right away');
  assert.equal(contingencyLedger(book).reservedDraftCents, 120_000);
  book = run(book, { type: 'issue_draw', drawId: 'd2' });
  const ledger = contingencyLedger(book);
  assert.equal(ledger.issuedCents, 120_000);
  assert.equal(ledger.reservedDraftCents, 0);
  assert.equal(ledger.remainingCents, 380_000);
  const line = book.lines.find((item) => item.lineId === 'ln-foundation');
  assert.equal(line?.approvedCents, 1_000_000);
  assert.equal(priorBilledCents(book, 'ln-foundation'), 1_000_000);
});

test('the Contingency pool refuses a 1-cent overdraw, counting unissued draft reservations', () => {
  const row = (rowId: string, amountCents: number) => ({ rowId, description: `Synthetic change ${rowId}`, amountCents, attributedLineId: null, costCode: null });
  const book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'a' },
    { type: 'create_draft', drawId: 'b' },
    { type: 'add_contingency_row', drawId: 'a', row: row('r1', 300_000) },
  );
  assert.equal(contingencyLedger(book).remainingCents, 200_000);
  rejects(() => run(book, { type: 'add_contingency_row', drawId: 'b', row: row('r2', 200_001) }), 'contingency_overdraw');
  const full = run(book, { type: 'add_contingency_row', drawId: 'b', row: row('r2', 200_000) });
  assert.equal(contingencyLedger(full).remainingCents, 0);
  rejects(() => run(full, { type: 'add_contingency_row', drawId: 'a', row: row('r3', 1) }), 'contingency_overdraw');
  const released = run(full, { type: 'remove_contingency_row', drawId: 'b', rowId: 'r2' });
  assert.equal(contingencyLedger(released).remainingCents, 200_000);
  rejects(() => run(full, { type: 'fund_contingency', fundedCents: 499_999 }), 'contingency_funding_below_use');
  rejects(
    () => run({ ...syntheticDrawBook(), contingency: { label: 'Contingency', fundedCents: null } }, { type: 'create_draft', drawId: 'z' }, { type: 'add_contingency_row', drawId: 'z', row: row('r9', 1) }),
    'contingency_not_funded',
  );
});

test('profit to date: Green, Yellow, Red, Gray "At target", and Gray "Not calculated"', () => {
  assert.deepEqual(profitStatus(12_500, 10_000, 12_000), { tone: 'green', label: 'Above target' });
  assert.deepEqual(profitStatus(11_000, 10_000, 12_000), { tone: 'yellow', label: 'Below target' });
  assert.deepEqual(profitStatus(10_000, 10_000, 12_000), { tone: 'yellow', label: 'Below target' });
  assert.deepEqual(profitStatus(9_000, 10_000, 12_000), { tone: 'red', label: 'Loss' });
  assert.deepEqual(profitStatus(12_000, 10_000, 12_000), { tone: 'gray', label: 'At target' });
  assert.deepEqual(profitStatus(12_000, null, null), { tone: 'gray', label: 'Not calculated' });

  // $80 prior + $45 current against $100 cost / $120 target is Green while the current Draw bills $45.
  const base = syntheticDrawBook();
  base.lines.push({
    lineId: 'ln-small',
    categoryId: 'cat-finish',
    label: 'Trim',
    approvedCents: 20_000,
    markupBps: 2000,
    manualCostCents: 10_000,
    overrideCostCents: null,
    done: false,
    costCode: null,
  });
  let book = run(
    base,
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 825 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-small', currentCents: 8_000 },
    { type: 'issue_draw', drawId: 'd1' },
    { type: 'create_draft', drawId: 'd2' },
    { type: 'set_tax_rate', drawId: 'd2', taxRateBps: 825 },
    { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-small', currentCents: 4_500 },
  );
  let row = drawHelperRow(book, 'd2', 'ln-small');
  assert.equal(row.priorBilledCents, 8_000);
  assert.equal(row.actualDrawCents, 4_500);
  assert.equal(row.toDateCents, 12_500);
  assert.equal(row.recordedCostCents, 10_000);
  assert.equal(row.targetBeforeTaxCents, 12_000);
  assert.equal(row.suggestedBillCents, 4_000);
  assert.equal(row.suggestedTaxCents, 330, 'tax is shown separately: 8.25% of $40.00');
  assert.equal(row.suggestedCustomerChargeCents, 4_330);
  assert.equal(row.differenceFromSuggestedCents, 500);
  assert.deepEqual(row.status, { tone: 'green', label: 'Above target' });

  for (const [current, label] of [[3_000, 'Below target'], [1_000, 'Loss'], [4_000, 'At target']] as const) {
    book = run(book, { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-small', currentCents: current });
    assert.equal(drawHelperRow(book, 'd2', 'ln-small').status.label, label);
  }

  // Missing cost is "Not calculated", never treated as $0 cost.
  const missing = drawHelperRow(book, 'd2', 'ln-walls');
  assert.equal(missing.recordedCostCents, null);
  assert.equal(missing.targetBeforeTaxCents, null);
  assert.equal(missing.suggestedBillCents, null);
  assert.deepEqual(missing.status, { tone: 'gray', label: 'Not calculated' });

  // An override keeps recorded cost, override basis, suggestion and actual distinct, and shows its effect.
  book = run(book, { type: 'set_cost_override', lineId: 'ln-small', overrideCostCents: 11_000 });
  row = drawHelperRow(book, 'd2', 'ln-small');
  assert.equal(row.recordedCostCents, 10_000);
  assert.equal(row.overrideCostCents, 11_000);
  assert.equal(row.basisCostCents, 11_000);
  assert.equal(row.targetBeforeTaxCents, 13_200);
  assert.equal(row.overrideEffectCents, 1_200);
  assert.equal(row.suggestedBillCents, 5_200);
  assert.equal(row.actualDrawCents, 4_000);

  // Missing markup is also "Not calculated".
  book = run(book, { type: 'set_markup', lineId: 'ln-small', markupBps: null });
  assert.equal(drawHelperRow(book, 'd2', 'ln-small').status.label, 'Not calculated');
});

test('a missing tax rate blocks issue; an explicit 0% is allowed', () => {
  const book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 100_000 },
  );
  assert.deepEqual(issueBlockers(book, 'd1'), ['tax_rate_missing']);
  assert.equal(drawTotals(book, 'd1').taxCents, null);
  assert.equal(drawTotals(book, 'd1').customerChargeCents, null);
  rejects(() => run(book, { type: 'issue_draw', drawId: 'd1' }), 'tax_rate_missing');
  const zero = run(book, { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 0 });
  assert.deepEqual(issueBlockers(zero, 'd1'), []);
  assert.equal(drawTotals(zero, 'd1').taxCents, 0);
  const issued = run(zero, { type: 'issue_draw', drawId: 'd1' });
  assert.equal(issued.draws[0]?.issue?.snapshot.taxRateBps, 0);
  rejects(() => run(issued, { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 1 }), 'draw_issued_locked');
  rejects(() => run(issued, { type: 'issue_draw', drawId: 'd1' }), 'draw_already_issued');
  rejects(() => run(syntheticDrawBook(), { type: 'create_draft', drawId: 'e' }, { type: 'set_tax_rate', drawId: 'e', taxRateBps: 0 }, { type: 'issue_draw', drawId: 'e' }), 'draw_empty');
});

test('money and percent text: missing is not zero, and signs are kept', () => {
  assert.equal(parseMoney(''), null);
  assert.equal(parseMoney('0'), 0);
  assert.equal(parseMoney('$1,234.5'), 123_450);
  assert.throws(() => parseMoney('1.234'));
  assert.equal(parsePercent('62.5'), 6250);
  assert.equal(parsePercent(''), null);
  assert.throws(() => parsePercent('100.01'));
  assert.equal(formatMoney(0), '$0.00');
  assert.equal(formatMoney(1), '$0.01');
  assert.equal(formatMoney(-1), '-$0.01');
  assert.equal(formatMoney(null), 'Not entered');
  assert.equal(formatRate(null), 'Not chosen');
  assert.equal(formatRate(0), '0%');
  assert.equal(formatRate(825), '8.25%');
  assert.equal(formatRate(850), '8.5%');
});

test('untrusted command shapes are refused before they reach the engine', () => {
  assert.throws(() => parseDrawCommand({ type: 'drop_tables' }), (error: unknown) => error instanceof DrawsError && error.code === 'command_unknown');
  assert.throws(() => parseDrawCommand({ type: 'set_line_amount', drawId: 'd', lineId: 'l', currentCents: '5' }), (error: unknown) => error instanceof DrawsError && error.code === 'command_field_invalid');
  assert.throws(() => parseDrawCommand({ type: 'set_tax_rate', drawId: 'd' }), (error: unknown) => error instanceof DrawsError && error.code === 'command_field_invalid');
  assert.deepEqual(parseDrawCommand({ type: 'set_tax_rate', drawId: 'd', taxRateBps: null }), { type: 'set_tax_rate', drawId: 'd', taxRateBps: null });
  rejects(() => run(syntheticDrawBook(), { type: 'create_draft', drawId: 'd' }, { type: 'set_line_amount', drawId: 'd', lineId: 'ln-walls', currentCents: 1.5 }), 'money_not_whole_cents');
  rejects(() => run(syntheticDrawBook(), { type: 'create_draft', drawId: 'd' }, { type: 'set_line_amount', drawId: 'd', lineId: 'ln-walls', currentCents: -1 }), 'money_not_whole_cents');
});
