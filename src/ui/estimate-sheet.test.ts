import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deriveDraft, estimateRows, estimateTotalLabel, freezeTemplate, setManualCost, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { estimateColumns, estimateCostTotal, estimateNarrow, estimateSheetRows, lineIdOfKey, lineKey } from './estimate-sheet.ts';

const template = freezeTemplate(JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate);

test('Estimate sheet: Item to Helper, nothing sorts, Quantity on the right on a phone', () => {
  assert.deepEqual(estimateColumns.map((column) => column.title), ['Item', 'Quantity', 'Unit', 'Unit cost', 'Cost', 'Markup', 'Charge', 'Helper']);
  assert.ok(estimateColumns.every((column) => column.sortable === false), 'a banded sheet keeps the document order');
  assert.deepEqual(estimateColumns.filter((column) => column.type === 'cents').map((column) => column.key), ['unitCost', 'cost', 'charge']);
  assert.deepEqual([estimateNarrow.main, estimateNarrow.side], ['item', 'quantity']);
});

test('Estimate sheet: a dark band per category, its lines, then the totals row', () => {
  const draft = deriveDraft(template, 'SYN-JOB-1');
  const sheet = estimateSheetRows(estimateRows(template, draft));
  assert.deepEqual(sheet.map((row) => [row.key, row.className]), [
    ['band:rough-carpentry', 'row-band-category'],
    ['line:materials', 'estimate-line'],
    ['band:flooring', 'row-band-category'],
    ['line:carpet', 'estimate-line'],
    ['line:exterior-doors', 'estimate-line'],
    ['total', 'row-total'],
  ]);
  assert.equal(lineIdOfKey(lineKey('carpet')), 'carpet');
  assert.equal(lineIdOfKey('band:flooring'), null);
  assert.equal(lineIdOfKey('total'), null);
});

test('Estimate sheet: the totals row is the model total; cost sums the lines that have a charge; missing is never zero', () => {
  const draft = deriveDraft(template, 'SYN-JOB-1');
  // Materials 10 × $20.00 = $200.00 cost, $220.00 charge; Carpet $0; Exterior doors has no quantity.
  const partial = estimateSheetRows(estimateRows(template, draft)).at(-1)!;
  assert.equal(partial.kind, 'total');
  if (partial.kind !== 'total') return;
  assert.equal(partial.chargeCents, 22_000);
  assert.equal(partial.costCents, 20_000);
  assert.equal(partial.complete, false);
  assert.equal(partial.label, 'Partial estimate total (1 incomplete line)');

  const counted = setQuantity(draft, 'exterior-doors', 2);
  const rows = estimateRows(template, counted);
  const total = estimateSheetRows(rows).at(-1)!;
  assert.ok(total.kind === 'total');
  if (total.kind !== 'total') return;
  // Doors 2 × $450.00 = $900.00 cost, plus 10% = $990.00 charge.
  assert.deepEqual([total.costCents, total.chargeCents, total.complete, total.label], [110_000, 121_000, true, 'Estimate total']);
  assert.equal(total.chargeCents, estimateTotalLabel(rows).cents, 'the same figure estimate.read gives agents');

  const none = setQuantity(setQuantity(setQuantity(draft, 'materials', null), 'carpet', null), 'exterior-doors', null);
  assert.equal(estimateCostTotal(estimateRows(template, none)), null);
});

test('Estimate sheet: the only tinted row is a line cut off from its calculation, in red, and the manual cost is the cost used', () => {
  const draft = setManualCost(deriveDraft(template, 'SYN-JOB-1'), 'materials', 15_000);
  const sheet = estimateSheetRows(estimateRows(template, draft));
  const materials = sheet.find((row) => row.key === 'line:materials')!;
  assert.equal(materials.className, 'estimate-line tone-red');
  assert.ok(materials.kind === 'line' && materials.overridden);
  assert.deepEqual(sheet.filter((row) => row.className.includes('tone-')).map((row) => row.key), ['line:materials']);
  const total = sheet.at(-1)!;
  assert.ok(total.kind === 'total');
  if (total.kind === 'total') assert.deepEqual([total.costCents, total.chargeCents], [15_000, 16_500]);
});
