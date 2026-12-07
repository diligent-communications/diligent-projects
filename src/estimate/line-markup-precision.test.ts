// A working Estimate line can carry a markup finer than a whole basis point: up to six decimal places of a percent,
// kept as one exact rate (`markupMicroPercent`, the percent × 1,000,000) and used by pricing, grouped amounts, rows and
// the calculation text. Whole-basis-point and default markups keep their stored shape and arithmetic. Synthetic only.

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEstimateLineMarkup, parseEstimatePercent } from './estimate-input.ts';
import {
  calculationText,
  chargeBeforeTaxCents,
  chargeBeforeTaxCentsAtMicroPercent,
  acceptedLineMarkup,
  estimateRows,
  estimateTotalLabel,
  formatMarkupMicroPercent,
  groupedEstimateAmounts,
  lineMarkupMicroPercent,
  maxEstimateMarkupBps,
  moveLine,
  projectLine,
  putLine,
  reconnect,
  renameEstimateLine,
  setEstimateOwnerItem,
  setEstimateTaxable,
  setManualCost,
  setQuantityThousandths,
  type LineTableRow,
  type StructuredEstimate,
} from './model.ts';

// 12.345678% as an exact rate.
const fine = 12_345_678;

function draft(): StructuredEstimate {
  let estimate: StructuredEstimate = {
    jobId: 'SYN-FINE-1', templateId: 'rough-bid-starter', templateName: 'Synthetic', taxApplied: false,
    defaultMarkupBps: 1000, taxRateBps: 1025,
    categories: [{ categoryId: 'syn-cat', code: 'S01', name: 'Synthetic Category' }],
    items: [
      { itemId: 'syn-item', categoryId: 'syn-cat', code: 'S01.1', name: 'Synthetic Item' },
      { itemId: 'syn-other', categoryId: 'syn-cat', code: 'S01.2', name: 'Synthetic Other' },
    ],
    lines: [],
  };
  estimate = putLine(estimate, { lineId: 'syn-fine', itemId: 'syn-item', name: 'Synthetic fine rate', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupMicroPercent: fine });
  estimate = putLine(estimate, { lineId: 'syn-whole', itemId: 'syn-item', name: 'Synthetic whole rate', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: 1235 });
  estimate = putLine(estimate, { lineId: 'syn-default', itemId: 'syn-other', name: 'Synthetic default rate', unit: 'EA', quantityThousandths: 2500, unitCostCents: 1999 });
  return estimate;
}

const line = (estimate: StructuredEstimate, lineId: string) => estimate.lines.find((entry) => entry.lineId === lineId)!;

test('a six-decimal line rate is stored once and priced exactly, not at the nearest basis point', () => {
  const estimate = draft();
  const saved = line(estimate, 'syn-fine');
  assert.equal(saved.markupBps, null);
  assert.equal(saved.markupMicroPercent, fine);
  assert.equal(lineMarkupMicroPercent(saved, estimate.defaultMarkupBps), fine);
  // 1,000.00 × 1.12345678 = 1,123.45678 → 1,123.46; the nearest basis point (12.35%) would give 1,123.50.
  const fineProjection = projectLine(saved, estimate.defaultMarkupBps, estimate.taxRateBps);
  assert.equal(fineProjection.chargeBeforeTaxCents, 112_346);
  assert.equal(fineProjection.taxCents, 11_515);
  assert.equal(fineProjection.totalCents, 123_861);
  assert.equal(projectLine(line(estimate, 'syn-whole'), estimate.defaultMarkupBps, estimate.taxRateBps).chargeBeforeTaxCents, 112_350);
  // Tax and totals stay per line and are summed afterwards, as before.
  const total = estimateTotalLabel(estimateRows(null, estimate));
  const parts = estimate.lines.map((entry) => projectLine(entry, estimate.defaultMarkupBps, estimate.taxRateBps));
  assert.equal(total.amounts.afterMarkupCents, parts.reduce((sum, part) => sum + part.chargeBeforeTaxCents!, 0));
  assert.equal(total.amounts.taxCents, parts.reduce((sum, part) => sum + part.taxCents!, 0));
});

test('whole-basis-point and default lines keep their stored shape and the same arithmetic', () => {
  const estimate = draft();
  assert.deepEqual(Object.keys(line(estimate, 'syn-whole')), ['lineId', 'itemId', 'categoryId', 'name', 'unit', 'note', 'unitCostCents', 'markupBps', 'quantityThousandths', 'manualCostCents', 'link', 'taxable']);
  assert.equal(Object.hasOwn(line(estimate, 'syn-default'), 'markupMicroPercent'), false);
  assert.equal(line(estimate, 'syn-default').markupBps, null);
  // The shared fixed-point path gives exactly the earlier whole-basis-point result, including its range guard.
  let seed = 7;
  const next = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit;
  for (let index = 0; index < 20_000; index += 1) {
    const cost = index % 2 ? next(1_000_000) : next(2_000_000_000) * 4_000 + next(4_000);
    const bps = next(maxEstimateMarkupBps + 1);
    const product = BigInt(cost) * BigInt(10_000 + bps);
    if (product > BigInt(Number.MAX_SAFE_INTEGER - 5_000)) {
      assert.throws(() => chargeBeforeTaxCents(cost, bps), { code: 'amount_out_of_range' });
      assert.throws(() => chargeBeforeTaxCentsAtMicroPercent(cost, bps * 10_000), { code: 'amount_out_of_range' });
      continue;
    }
    assert.equal(chargeBeforeTaxCentsAtMicroPercent(cost, bps * 10_000), Math.floor((cost * (10_000 + bps) + 5_000) / 10_000));
    assert.equal(chargeBeforeTaxCents(cost, bps), chargeBeforeTaxCentsAtMicroPercent(cost, bps * 10_000));
  }
  const limit = Number.MAX_SAFE_INTEGER - 5_000;
  const cost = Math.floor(limit / 10_100);
  assert.doesNotThrow(() => chargeBeforeTaxCents(cost, 100));
  assert.throws(() => chargeBeforeTaxCents(cost + 1, 100), { code: 'amount_out_of_range' });
  assert.throws(() => chargeBeforeTaxCentsAtMicroPercent(cost + 1, 1_000_000), { code: 'amount_out_of_range' });
  assert.throws(() => chargeBeforeTaxCents(100, 12.5), { code: 'markup_not_whole_basis_points' });
});

test('an exact rate that is not valid, or sent beside another rate, is refused before anything changes', () => {
  const estimate = draft();
  const attempt = (fields: Record<string, unknown>) => () => putLine(estimate, { lineId: 'syn-whole', ...fields } as Parameters<typeof putLine>[1]);
  const refused = { code: /^invalid_input:/ };
  assert.throws(attempt({ markupBps: 1500, markupMicroPercent: fine }), refused);
  assert.throws(attempt({ markupMicroPercent: 12_340_000 }), /send it as markupBps/);
  assert.throws(attempt({ markupMicroPercent: 0 }), /send it as markupBps/);
  assert.throws(attempt({ markupMicroPercent: -1 }), refused);
  assert.throws(attempt({ markupMicroPercent: 12_345_678.5 }), refused);
  assert.throws(attempt({ markupMicroPercent: maxEstimateMarkupBps * 10_000 + 1 }), refused);
  assert.throws(attempt({ markupMicroPercent: '12345678' }), refused);
  assert.throws(attempt({ markupMicroPercent: null }), refused);
  assert.equal(line(estimate, 'syn-whole').markupBps, 1235);
});

test('unrelated edits keep the exact rate; a deliberate markup change replaces it', () => {
  let estimate = draft();
  const kept = () => assert.equal(line(estimate, 'syn-fine').markupMicroPercent, fine);
  estimate = putLine(estimate, { lineId: 'syn-fine', unitCostCents: 120_000, unit: 'EA', note: 'Synthetic note', taxable: false }); kept();
  estimate = setQuantityThousandths(estimate, 'syn-fine', 2500); kept();
  estimate = renameEstimateLine(estimate, 'syn-fine', 'Synthetic renamed'); kept();
  estimate = setEstimateTaxable(estimate, ['syn-fine'], true); kept();
  estimate = setManualCost(estimate, 'syn-fine', 50_000); kept();
  assert.equal(projectLine(line(estimate, 'syn-fine'), estimate.defaultMarkupBps).chargeBeforeTaxCents, chargeBeforeTaxCentsAtMicroPercent(50_000, fine));
  estimate = reconnect(estimate, 'syn-fine'); kept();
  estimate = moveLine(estimate, 'syn-fine', 'syn-other', null); kept();
  estimate = setEstimateOwnerItem(estimate, { lineId: 'syn-fine', ownerSupplied: true }); kept();
  estimate = setEstimateOwnerItem(estimate, { lineId: 'syn-fine', ownerSupplied: false }); kept();

  const whole = putLine(estimate, { lineId: 'syn-fine', markupBps: 1500 });
  assert.equal(line(whole, 'syn-fine').markupBps, 1500);
  assert.equal(Object.hasOwn(line(whole, 'syn-fine'), 'markupMicroPercent'), false);
  const zero = putLine(estimate, { lineId: 'syn-fine', markupBps: 0 });
  assert.equal(line(zero, 'syn-fine').markupBps, 0);
  assert.equal(Object.hasOwn(line(zero, 'syn-fine'), 'markupMicroPercent'), false);
  const followsDefault = putLine(estimate, { lineId: 'syn-fine', markupBps: null });
  assert.equal(line(followsDefault, 'syn-fine').markupBps, null);
  assert.equal(Object.hasOwn(line(followsDefault, 'syn-fine'), 'markupMicroPercent'), false);
  assert.equal(lineMarkupMicroPercent(line(followsDefault, 'syn-fine'), estimate.defaultMarkupBps), 10_000_000);
  const another = putLine(whole, { lineId: 'syn-fine', markupMicroPercent: 1 });
  assert.equal(line(another, 'syn-fine').markupBps, null);
  assert.equal(line(another, 'syn-fine').markupMicroPercent, 1);
});

test('rows, calculation text and grouped amounts read the exact rate; whole-rate rows are unchanged', () => {
  const estimate = draft();
  const rows = estimateRows(null, estimate).filter((row): row is LineTableRow => row.kind === 'line');
  const fineRow = rows.find((row) => row.lineId === 'syn-fine')!;
  assert.equal(fineRow.markupBps, null);
  assert.equal(fineRow.markupMicroPercent, fine);
  assert.equal(fineRow.markupSource, 'line');
  assert.equal(calculationText(fineRow), '1 × $1,000.00 = $1,000.00. Cost used $1,000.00, plus 12.345678% markup = $1,123.46 charge.');
  const wholeRow = rows.find((row) => row.lineId === 'syn-whole')!;
  assert.equal(wholeRow.markupBps, 1235);
  assert.equal(Object.hasOwn(wholeRow, 'markupMicroPercent'), false);
  assert.equal(calculationText(wholeRow), '1 × $1,000.00 = $1,000.00. Cost used $1,000.00, plus 12.35% markup = $1,123.50 charge.');
  assert.equal(rows.find((row) => row.lineId === 'syn-default')!.markupSource, 'default');

  const grouped = { ...estimate, items: estimate.items.map((item) => item.itemId === 'syn-item' ? { ...item, grouped: true } : item) };
  const children = grouped.lines.filter((entry) => entry.itemId === 'syn-item');
  // 1,000.00 × 1.12345678 + 1,000.00 × 1.1235, rounded once at the group: 2,246.95678 → 2,246.96.
  assert.equal(groupedEstimateAmounts(grouped, children).afterMarkupCents, 224_696);
  const wholeOnly = children.filter((entry) => entry.lineId === 'syn-whole');
  assert.equal(groupedEstimateAmounts(grouped, wholeOnly).afterMarkupCents, 112_350);
  assert.equal(groupedEstimateAmounts(grouped, wholeOnly).totalCents, 112_350 + Math.round(112_350 * 0.1025));
});

test('an accepted line keeps an exact rate as it is, never rounded and never the default', () => {
  const estimate = draft();
  assert.deepEqual(acceptedLineMarkup(line(estimate, 'syn-fine'), estimate.defaultMarkupBps), { markupBps: null, markupMicroPercent: fine });
  assert.deepEqual(acceptedLineMarkup(line(estimate, 'syn-whole'), estimate.defaultMarkupBps), { markupBps: 1235 });
  assert.deepEqual(acceptedLineMarkup(line(estimate, 'syn-default'), estimate.defaultMarkupBps), { markupBps: 1000 });
});

test('the percent text shows every decimal place the rate has, and line entry accepts up to six', () => {
  assert.equal(formatMarkupMicroPercent(fine), '12.345678%');
  assert.equal(formatMarkupMicroPercent(1), '0.000001%');
  assert.equal(formatMarkupMicroPercent(250_000_000), '250%');
  assert.equal(formatMarkupMicroPercent(12_340_000), '12.34%');
  assert.deepEqual(parseEstimateLineMarkup('12.345678'), { markupMicroPercent: fine });
  assert.deepEqual(parseEstimateLineMarkup('12.345678%'), { markupMicroPercent: fine });
  assert.deepEqual(parseEstimateLineMarkup('12.340000'), { markupBps: 1234 });
  assert.deepEqual(parseEstimateLineMarkup('12.34'), { markupBps: 1234 });
  assert.deepEqual(parseEstimateLineMarkup('0'), { markupBps: 0 });
  assert.deepEqual(parseEstimateLineMarkup(' '), { markupBps: null });
  assert.throws(() => parseEstimateLineMarkup('12.3456789'), /up to six decimal places/);
  assert.throws(() => parseEstimateLineMarkup('-1'), /up to six decimal places/);
  assert.throws(() => parseEstimateLineMarkup('10000.000001'), /outside the range/);
  // The estimate's default markup keeps whole basis points.
  assert.throws(() => parseEstimatePercent('12.345'), /up to two decimal places/);
});
