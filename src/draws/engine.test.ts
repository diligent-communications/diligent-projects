import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { issueGate, runScreenCommand, textState } from './client.ts';
import { applyDrawCommand, parseDrawCommand, type CommandContext, type DrawCommand } from './commands.ts';
import {
  contingencyLedger,
  drawHelperRow,
  drawTotals,
  issueBlockers,
  lineCeilingCents,
  parseNewBook,
  percentCompleteIsStale,
  percentCompleteSuggestionCents,
  priorBilledCents,
  profitStatus,
} from './engine.ts';
import { syntheticDrawBook } from './fixtures.ts';
import { checkedSum, DrawsError, errorMessage, formatMoney, formatRate, hasMessage, parseDrawAmount, parseMoney, parsePercent, type DrawBook } from './model.ts';

let sequence = 0;
function context(): CommandContext {
  sequence += 1;
  return {
    actor: { kind: 'person', label: 'Synthetic person' },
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

test('the amount box distinguishes cents from a percent with an adjacent suffix', () => {
  assert.deepEqual(parseDrawAmount('70%'), { kind: 'percent', bps: 7000 });
  assert.deepEqual(parseDrawAmount('62.5%'), { kind: 'percent', bps: 6250 });
  assert.deepEqual(parseDrawAmount('70'), { kind: 'amount', cents: 7000 });
  assert.deepEqual(parseDrawAmount(''), { kind: 'amount', cents: 0 });
  for (const text of ['70 %', '%']) rejects(() => parseDrawAmount(text), 'percent_not_whole_bps');
});

test('fixed-price remainder replaces the draft amount and goes stale when earlier billing changes', () => {
  const lineId = 'ln-foundation';
  const remainder = { type: 'bill_remainder', drawId: 'later', lineId } as const;
  let book = run(syntheticDrawBook(),
    { type: 'create_draft', drawId: 'earlier' }, { type: 'create_draft', drawId: 'later' },
    { type: 'set_tax_rate', drawId: 'earlier', taxRateBps: 0 }, { type: 'set_tax_rate', drawId: 'later', taxRateBps: 0 },
    { type: 'apply_percent_complete', drawId: 'earlier', lineId, percentCompleteBps: 5000 },
    remainder, { type: 'issue_draw', drawId: 'earlier' },
  );
  rejects(() => run(book, { type: 'issue_draw', drawId: 'later' }), 'percent_complete_stale');
  book = run(book, { type: 'apply_percent_complete', drawId: 'later', lineId, percentCompleteBps: 7000 });
  assert.equal(drawHelperRow(book, 'later', lineId).actualDrawCents, 200_000);
  const leftBefore = drawHelperRow(book, 'later', lineId).unusedAllowanceCents;
  book = run(book, remainder);
  const row = drawHelperRow(book, 'later', lineId);
  assert.deepEqual([row.actualDrawCents, row.percentCompleteBps, row.unusedAllowanceCents], [200_000 + leftBefore, 10000, 0]);
  rejects(() => run(book, { type: 'set_line_amount', drawId: 'later', lineId, currentCents: 500_001 }), 'line_ceiling_exceeded');
  book = run(book, { type: 'mark_line_done', lineId, done: true });
  rejects(() => run(book, remainder), 'line_finished');
  assert.equal(drawHelperRow(book, 'later', lineId).actualDrawCents, 500_000);
});

test('Cost-Plus remainder uses recorded cost and accepted markup less earlier billing', () => {
  const fixture = syntheticDrawBook();
  const line = fixture.lines[0]!;
  const lineId = line.lineId;
  Object.assign(line, { pricing: 'cost_plus', markupBps: null });
  const remainder = { type: 'bill_remainder', drawId: 'later', lineId } as const;
  const blank = run(fixture, { type: 'create_draft', drawId: 'later' });
  rejects(() => run(blank, remainder), 'cost_plus_cost_missing');
  const costed = run(blank, { type: 'set_manual_cost', lineId, manualCostCents: 100_000 });
  rejects(() => run(costed, remainder), 'cost_plus_markup_missing');
  costed.lines[0]!.markupBps = 2000;
  const book = run(costed,
    { type: 'create_draft', drawId: 'earlier' }, { type: 'set_tax_rate', drawId: 'earlier', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'earlier', lineId, currentCents: 70_000 }, { type: 'issue_draw', drawId: 'earlier' }, remainder,
  );
  const row = drawHelperRow(book, 'later', lineId);
  assert.deepEqual([row.actualDrawCents, row.percentCompleteBps, row.unusedAllowanceCents], [50_000, null, 0]);
  rejects(() => run(book, { type: 'set_line_amount', drawId: 'later', lineId, currentCents: 50_001 }), 'line_ceiling_exceeded');
});

test('Cost-Plus needs recorded cost and accepted markup, and a zero markup can bill past the estimate', () => {
  const fixture = syntheticDrawBook();
  const missingMarkup = fixture.lines[0]!;
  const noMarkup = fixture.lines[1]!;
  Object.assign(missingMarkup, { pricing: 'cost_plus', markupBps: null });
  Object.assign(noMarkup, { pricing: 'cost_plus', markupBps: 0, approvedCents: 0 });
  const setAmount = (lineId: string, currentCents: number) => ({ type: 'set_line_amount' as const, drawId: 'd1', lineId, currentCents });
  const book = run(fixture, { type: 'create_draft', drawId: 'd1' }, { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 0 });
  rejects(() => run(book, setAmount(noMarkup.lineId, 1)), 'cost_plus_cost_missing');
  const recorded = run(book,
    { type: 'set_manual_cost', lineId: missingMarkup.lineId, manualCostCents: 5 },
    { type: 'set_manual_cost', lineId: noMarkup.lineId, manualCostCents: 5 },
    { type: 'set_cost_override', lineId: noMarkup.lineId, overrideCostCents: 9 },
  );
  assert.equal(lineCeilingCents(recorded, missingMarkup), null);
  assert.equal(lineCeilingCents(recorded, noMarkup), 5);
  assert.equal(drawHelperRow(recorded, 'd1', noMarkup.lineId).suggestedBillCents, 5);
  rejects(() => run(recorded, setAmount(missingMarkup.lineId, 1)), 'cost_plus_markup_missing');
  rejects(() => run(recorded, setAmount(noMarkup.lineId, 6)), 'line_ceiling_exceeded');
  rejects(() => run(recorded, { type: 'set_manual_cost', lineId: noMarkup.lineId, manualCostCents: Number.MAX_SAFE_INTEGER }), 'amount_out_of_range');
  const issued = run(recorded, setAmount(noMarkup.lineId, 5), { type: 'issue_draw', drawId: 'd1' });
  assert.equal(issued.draws[0]?.issue?.snapshot.totals.subtotalCents, 5);
});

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

test('a finished line refuses new billing with its own code until it is reopened', () => {
  let book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-grading', currentCents: 250_000 },
    { type: 'issue_draw', drawId: 'd1' },
    { type: 'mark_line_done', lineId: 'ln-grading', done: true },
    { type: 'create_draft', drawId: 'd2' },
    { type: 'set_tax_rate', drawId: 'd2', taxRateBps: 0 },
  );
  rejects(() => run(book, { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-grading', currentCents: 1 }), 'line_finished');
  rejects(() => run(book, { type: 'apply_percent_complete', drawId: 'd2', lineId: 'ln-grading', percentCompleteBps: 10_000 }), 'line_finished');
  assert.match(errorMessage(new DrawsError('line_finished')), /reopen/i);
  // Setting $0 adds nothing, so it is allowed. Other lines bill as usual.
  book = run(book, { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-grading', currentCents: 0 });
  book = run(book, { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-foundation', currentCents: 100_000 });
  // Nothing is repriced or moved: approved, prior billing and unused allowance stay, Contingency is untouched.
  const row = drawHelperRow(book, 'd2', 'ln-grading');
  assert.deepEqual([row.approvedCents, row.priorBilledCents, row.unusedAllowanceCents], [300_000, 250_000, 50_000]);
  assert.equal(contingencyLedger(book).remainingCents, 500_000);

  // Reopen: billing is allowed again, up to the approved amount and no further.
  book = run(book, { type: 'mark_line_done', lineId: 'ln-grading', done: false });
  rejects(() => run(book, { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-grading', currentCents: 50_001 }), 'line_ceiling_exceeded');
  book = run(book, { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-grading', currentCents: 50_000 });
  assert.equal(drawHelperRow(book, 'd2', 'ln-grading').unusedAllowanceCents, 0);
  assert.deepEqual(issueBlockers(book, 'd2'), []);
});

test('a draft amount already on a line when it is finished stands, and can be lowered but not raised', () => {
  let book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-grading', currentCents: 100_000 },
    { type: 'mark_line_done', lineId: 'ln-grading', done: true },
  );
  assert.equal(drawHelperRow(book, 'd1', 'ln-grading').actualDrawCents, 100_000);
  rejects(() => run(book, { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-grading', currentCents: 100_001 }), 'line_finished');
  book = run(book, { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-grading', currentCents: 60_000 });
  assert.equal(drawHelperRow(book, 'd1', 'ln-grading').actualDrawCents, 60_000);
  rejects(() => run(book, { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-grading', currentCents: 100_000 }), 'line_finished');
  assert.deepEqual(issueBlockers(book, 'd1'), [], 'the standing amount can still be issued');
  book = run(book, { type: 'issue_draw', drawId: 'd1' });
  assert.equal(priorBilledCents(book, 'ln-grading'), 60_000);
});

test('finishing or reopening a line never changes an issued Draw', () => {
  let book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-grading', currentCents: 250_000 },
    { type: 'issue_draw', drawId: 'd1' },
  );
  const issued = structuredClone(book.draws.find((draw) => draw.drawId === 'd1'));
  const totals = drawTotals(book, 'd1');
  book = run(book, { type: 'mark_line_done', lineId: 'ln-grading', done: true });
  assert.deepEqual(book.draws.find((draw) => draw.drawId === 'd1'), issued);
  assert.deepEqual(drawTotals(book, 'd1'), totals);
  assert.equal(drawHelperRow(book, 'd1', 'ln-grading').actualDrawCents, 250_000);
  book = run(book, { type: 'mark_line_done', lineId: 'ln-grading', done: false });
  assert.deepEqual(book.draws.find((draw) => draw.drawId === 'd1'), issued);
  assert.deepEqual(drawTotals(book, 'd1'), totals);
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

/* ---------------------------------------------------------------- review fixes */

test('a cost override never hides a loss: status and profit stay on actual recorded cost', () => {
  // $10,000 recorded cost, 20% markup, $8,000 billed is a Loss.
  let book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_manual_cost', lineId: 'ln-walls', manualCostCents: 1_000_000 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 800_000 },
  );
  let row = drawHelperRow(book, 'd1', 'ln-walls');
  assert.deepEqual(row.status, { tone: 'red', label: 'Loss' });
  assert.equal(row.profitToDateCents, -200_000);

  // Override the basis to $1,000: the suggestion and target move, the status and profit do not.
  book = run(book, { type: 'set_cost_override', lineId: 'ln-walls', overrideCostCents: 100_000 });
  row = drawHelperRow(book, 'd1', 'ln-walls');
  assert.deepEqual(row.status, { tone: 'red', label: 'Loss' }, 'still Red on actual cost');
  assert.equal(row.profitToDateCents, -200_000, 'profit to date uses actual cost');
  assert.equal(row.recordedCostCents, 1_000_000);
  assert.equal(row.recordedTargetBeforeTaxCents, 1_200_000);
  assert.equal(row.basisCostCents, 100_000);
  assert.equal(row.targetBeforeTaxCents, 120_000, 'the override drives the target');
  assert.equal(row.suggestedBillCents, 120_000, 'and the suggestion');
  assert.equal(row.overrideEffectCents, -1_080_000, 'its effect is shown distinctly');
  assert.equal(row.basisProfitToDateCents, 700_000, 'profit on the override basis is shown only as the override effect');

  // A lower recorded cost later moves the status, because the status follows recorded cost.
  book = run(book, { type: 'set_manual_cost', lineId: 'ln-walls', manualCostCents: 500_000 });
  assert.deepEqual(drawHelperRow(book, 'd1', 'ln-walls').status, { tone: 'green', label: 'Above target' });
});

test('a percent-complete amount goes stale when another Draw is issued first, and blocks issue until recalculated', () => {
  let book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'create_draft', drawId: 'd2' },
    { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 0 },
    { type: 'set_tax_rate', drawId: 'd2', taxRateBps: 0 },
    // $10,000 line at 50% in both drafts: each figures $5,000 from $0 prior.
    { type: 'apply_percent_complete', drawId: 'd1', lineId: 'ln-foundation', percentCompleteBps: 5000 },
    { type: 'apply_percent_complete', drawId: 'd2', lineId: 'ln-foundation', percentCompleteBps: 5000 },
    { type: 'issue_draw', drawId: 'd1' },
  );
  const row = drawHelperRow(book, 'd2', 'ln-foundation');
  assert.equal(row.actualDrawCents, 500_000);
  assert.equal(row.percentCompleteStale, true);
  assert.ok(issueBlockers(book, 'd2').includes('percent_complete_stale'));
  rejects(() => run(book, { type: 'issue_draw', drawId: 'd2' }), 'percent_complete_stale');

  // Entering 50% again recomputes against the new prior billing: $0 this Draw, not a stale $5,000.
  book = run(book, { type: 'apply_percent_complete', drawId: 'd2', lineId: 'ln-foundation', percentCompleteBps: 5000 });
  assert.equal(drawHelperRow(book, 'd2', 'ln-foundation').actualDrawCents, 0);
  assert.equal(drawHelperRow(book, 'd2', 'ln-foundation').percentCompleteStale, false);
  // Entering 100% bills exactly the other half.
  book = run(book, { type: 'apply_percent_complete', drawId: 'd2', lineId: 'ln-foundation', percentCompleteBps: 10000 });
  assert.equal(drawHelperRow(book, 'd2', 'ln-foundation').actualDrawCents, 500_000);
  const issued = run(book, { type: 'issue_draw', drawId: 'd2' });
  assert.equal(priorBilledCents(issued, 'ln-foundation'), 1_000_000);
  assert.equal(percentCompleteIsStale(issued, 'd2', 'ln-foundation'), false);
});

test('a huge cost typo is refused when written, so every Draw stays readable', () => {
  const book = run(syntheticDrawBook(), { type: 'create_draft', drawId: 'd1' });
  // $10,000,000,000,000 at 20% markup would overflow the target calculation.
  const typo = 1_000_000_000_000_000;
  rejects(() => run(book, { type: 'set_manual_cost', lineId: 'ln-walls', manualCostCents: typo }), 'amount_out_of_range');
  rejects(() => run(book, { type: 'set_cost_override', lineId: 'ln-walls', overrideCostCents: typo }), 'amount_out_of_range');
  const large = 100_000_000_000;
  // A large but representable cost is fine; raising the markup until it overflows is refused.
  const ok = run(book, { type: 'set_manual_cost', lineId: 'ln-walls', manualCostCents: large });
  assert.equal(drawHelperRow(ok, 'd1', 'ln-walls').targetBeforeTaxCents, 120_000_000_000);
  rejects(() => run(ok, { type: 'set_markup', lineId: 'ln-walls', markupBps: 1_000_000 }), 'amount_out_of_range');
  // Bills whose sum on a line would overflow the target are refused when attached.
  const big = 400_000_000_000;
  const billed = run(
    book,
    { type: 'register_bill', source: 'synthetic_feed', bill: { billId: 'b1', vendorLabel: 'V', billNumber: '1', description: '', amountCents: big } },
    { type: 'register_bill', source: 'synthetic_feed', bill: { billId: 'b2', vendorLabel: 'V', billNumber: '2', description: '', amountCents: big } },
    { type: 'attach_bill', billId: 'b1', lineId: 'ln-walls' },
  );
  rejects(() => run(billed, { type: 'attach_bill', billId: 'b2', lineId: 'ln-walls' }), 'amount_out_of_range');
  // The checked sum refuses an unsafe total instead of rounding it.
  assert.throws(() => checkedSum([Number.MAX_SAFE_INTEGER, 1]), (error: unknown) => error instanceof DrawsError && error.code === 'amount_out_of_range');
  assert.equal(checkedSum([1, 2, 3]), 6);
  // A new book whose totals could not be held is refused.
  const huge = syntheticDrawBook();
  const first = huge.lines[0];
  assert.ok(first);
  huge.lines[0] = { ...first, approvedCents: Number.MAX_SAFE_INTEGER };
  rejects(() => parseNewBook(huge), 'amount_out_of_range');
});

test('every error code Draws can raise has a plain-language message', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const sources = ['engine.ts', 'commands.ts', 'packet.ts', 'vendor-bills.ts', 'model.ts', 'client.ts']
    .map((file) => readFileSync(join(here, file), 'utf8'))
    .concat(readFileSync(join(here, '../../server/draws-operations.ts'), 'utf8'))
    // The shared catalog's own refusals (invalid_input, base_revision_required...) reach the Draws screen too.
    .concat(readFileSync(join(here, '../../server/catalog.ts'), 'utf8'));
  const codes = new Set<string>();
  for (const source of sources) {
    for (const match of source.matchAll(/(?:DrawsError|DrawsRefusal|OperationFailure)\(\s*'([a-z_]+)'/g)) codes.add(match[1] ?? '');
    for (const match of source.matchAll(/requireText\([^,]+, '([a-z_]+)'/g)) codes.add(match[1] ?? '');
    for (const match of source.matchAll(/blockers\.push\('([a-z_]+)'\)/g)) codes.add(match[1] ?? '');
    for (const match of source.matchAll(/refused\([^,]+, '([a-z_]+)'/g)) codes.add(match[1] ?? '');
  }
  for (const code of ['bill_field_required', 'contingency_amount_zero', 'tax_rate_out_of_range', 'packet_digest_mismatch', 'stale_base_revision', 'request_id_reused', 'base_revision_required', 'invalid_input']) {
    assert.ok(codes.has(code), `scan found ${code}`);
  }
  assert.ok(codes.size > 30, `found ${codes.size} codes`);
  assert.deepEqual([...codes].filter((code) => !hasMessage(code)), []);
  // An unknown code still never reaches people as a raw code.
  assert.equal(errorMessage(new DrawsError('something_new')), 'That change could not be made. Nothing was saved.');
});

test('issue is gated on blockers and on any unapplied or refused edit', () => {
  assert.deepEqual(issueGate([], {}), { canIssue: true, reasons: [] });
  assert.deepEqual(issueGate([], { 'tax:d1:': 'invalid' }), { canIssue: false, reasons: ['pending_edits'] });
  assert.deepEqual(issueGate(['tax_rate_missing'], { 'amount:d1:ln': 'dirty' }), { canIssue: false, reasons: ['tax_rate_missing', 'pending_edits'] });
  // Typed text is compared with the saved value: the same value is clean; anything else, or unreadable text, is pending.
  const money = (text: string) => parseMoney(text) ?? 0;
  assert.equal(textState('5000.00', 500_000, money), null);
  assert.equal(textState('5,000', 500_000, money), null);
  assert.equal(textState('6000', 500_000, money), 'dirty');
  assert.equal(textState('abc', 500_000, money), 'dirty');
  // Saved 8.25%, typed 825: pending, so the old 8.25% can never be issued in its place.
  assert.equal(textState('825', 825, (text) => parsePercent(text)), 'dirty');
  assert.equal(textState('8.25', 825, (text) => parsePercent(text)), null);
});

test('standalone screen commands apply locally; refused ones change nothing', async () => {
  const state = { book: run(syntheticDrawBook(), { type: 'create_draft', drawId: 'd1' }), revision: null };
  const refused = await runScreenCommand(state, { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 82_500 }, { actor: { kind: 'person' } });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'tax_rate_out_of_range');
  assert.equal(refused.error, 'Enter a tax rate from 0 to 100 percent, with up to two decimals.');
  assert.equal(refused.state, state);
  const applied = await runScreenCommand(state, { type: 'fund_contingency', fundedCents: 600_000 }, { actor: { kind: 'person' } });
  assert.equal(applied.ok, true);
  assert.equal(applied.state.book.contingency.fundedCents, 600_000);
  const marked = await runScreenCommand(applied.state, { type: 'set_markup', lineId: 'ln-walls', markupBps: 1500 }, { actor: { kind: 'person' } });
  assert.equal(marked.state.book.lines.find((line) => line.lineId === 'ln-walls')?.markupBps, 1500);
  const removed = await runScreenCommand(marked.state, { type: 'remove_draft', drawId: 'd1' }, { actor: { kind: 'person' } });
  assert.equal(removed.state.book.draws.length, 0);
});

test('the Draw Helper suggests a before-tax amount, its tax and the customer charge separately', () => {
  const book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_manual_cost', lineId: 'ln-walls', manualCostCents: 100_000 },
    { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 825 },
  );
  const row = drawHelperRow(book, 'd1', 'ln-walls');
  assert.equal(row.suggestedBillCents, 120_000);
  assert.equal(row.suggestedTaxCents, 9_900);
  assert.equal(row.suggestedCustomerChargeCents, 129_900);
  const panel = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'DrawHelperPanel.tsx'), 'utf8');
  const figures = panel.slice(panel.indexOf('data-helper-figures="draw"'), panel.indexOf('data-helper-figures="profit"'));
  assert.ok(figures.includes('suggestedCustomerChargeCents') && figures.includes('suggestedTaxCents'), 'the pane shows suggested tax and charge for the open line without expanding');
});

test('money values never break mid-number, at any width', () => {
  const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'draws.css'), 'utf8');
  // The screen lets long words wrap anywhere; money cells, totals and Helper figures opt out in one shared rule.
  assert.match(css, /\.draws-screen \.draws-num,\s*\.draws-screen \.draw-totals dd,\s*\.draws-screen \.draws-helper-figures dd \{ overflow-wrap: normal; \}/);
  assert.match(css, /\.draws-screen \.draws-num \{[^}]*white-space: nowrap;[^}]*\}/);
  // No narrower layout turns wrapping back on for a money cell.
  assert.doesNotMatch(css, /draws-num(?! small)[^{,]*\{[^}]*white-space: normal/);
  assert.doesNotMatch(css, /draws-num(?! small)[^{,]*\{[^}]*overflow-wrap: anywhere/);
});

test('packet money cells share the right edge of their headings and do not wrap', () => {
  const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'draws.css'), 'utf8');
  // The table's left align is more specific than .draws-num, so the packet's money cells need their own right-align.
  const rule = css.match(/\.draws-screen \.draws-table thead th\.draws-num,\s*\.draws-screen \.packet-lines td\.draws-num \{[^}]*\}/);
  assert.ok(rule, 'headings and packet money cells share one alignment rule');
  assert.match(rule[0], /text-align: right/);
  assert.match(rule[0], /white-space: nowrap/);
  // The stacked screen keeps the label on the left and the amount on the right, on one line. Print is outside this query.
  const narrow = css.match(/\.draws-screen \.draws-table \.draws-line-row td\.draws-num \{[^}]*\}/);
  assert.ok(narrow, 'the narrow screen still right-aligns packet money');
  assert.match(narrow[0], /text-align: right/);
  assert.match(narrow[0], /white-space: nowrap/);
  assert.match(css, /\.draws-screen \.draws-table \.draws-line-row td\.draws-num::before \{[^}]*text-align: left/);
  const stacked = css.slice(css.indexOf('@media screen and (max-width: 900px)'), css.indexOf(narrow[0]));
  assert.match(stacked, /\.draws-screen \.draws-table tfoot,/);
  const before = css.slice(0, css.indexOf(narrow[0]));
  assert.match(before.slice(before.lastIndexOf('@media')), /@media screen and \(max-width: 900px\)/);
});

test('the Draws heading size leaves the invoice title to the invoice face', () => {
  const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'draws.css'), 'utf8');
  assert.match(css, /\.draws-screen h2:not\(\.section-head\):where\(:not\(\.invoice-ident h2\)\) \{[^}]*font-size: var\(--base-text-size-sm\)/);
});

test('printed packets hide live data and keep the desktop table', () => {
  const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'draws.css'), 'utf8');
  const print = css.slice(css.indexOf('@media print'));
  assert.match(print, /\.draws-screen \.sheet-grid[^{]*\{ display: none !important; \}/, 'the live sheet, totals box and messages are hidden');
  assert.match(print, /\.draws-table \{ display: table; width: 100%; \}/);
  for (const match of css.matchAll(/@media ([^{]+)\{/g)) {
    const query = match[1] ?? '';
    if (query.includes('max-width')) assert.match(query, /^screen and /, `stacked layout is screen-only: ${query}`);
  }
});
