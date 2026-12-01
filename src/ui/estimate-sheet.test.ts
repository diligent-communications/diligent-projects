import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { proposalContent } from '../estimate/proposal.ts';
import { deriveDraft, estimateRows, estimateTotalLabel, freezeTemplate, setManualCost, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { editProposalRow, estimateColumns, estimateCostTotal, estimateNarrow, estimateSheetRows, lineIdOfKey, lineKey } from './estimate-sheet.ts';

const template = freezeTemplate(JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate);

test('Estimate sheet: Item to Helper, nothing sorts, Quantity on the right on a phone', () => {
  assert.deepEqual(estimateColumns.map((column) => column.title), ['Item', 'Quantity', 'Unit', 'Unit cost', 'Cost', 'Markup', 'Charge', 'Helper']);
  assert.ok(estimateColumns.every((column) => column.sortable === false), 'a banded sheet keeps the document order');
  assert.deepEqual(estimateColumns.filter((column) => column.type === 'cents').map((column) => column.key), ['unitCost', 'cost', 'charge']);
  assert.deepEqual([estimateNarrow.main, estimateNarrow.side], ['item', 'quantity']);
});

test('Estimate sheet: a dark band per category, its lines, then the totals row', () => {
  const draft = deriveDraft(template, 'SYN-JOB-1');
  const sheet = estimateSheetRows(estimateRows(template, draft), draft);
  assert.deepEqual(sheet.slice(0, sheet.findIndex((row) => row.key === 'proposal')).map((row) => [row.key, row.className]), [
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
  const partial = estimateSheetRows(estimateRows(template, draft), draft).find((row) => row.key === 'total')!;
  assert.equal(partial.kind, 'total');
  if (partial.kind !== 'total') return;
  assert.equal(partial.chargeCents, 22_000);
  assert.equal(partial.costCents, 20_000);
  assert.equal(partial.complete, false);
  assert.equal(partial.label, 'Partial estimate total (1 incomplete line)');

  const counted = setQuantity(draft, 'exterior-doors', 2);
  const rows = estimateRows(template, counted);
  const total = estimateSheetRows(rows, counted).find((row) => row.key === 'total')!;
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
  const sheet = estimateSheetRows(estimateRows(template, draft), draft);
  const materials = sheet.find((row) => row.key === 'line:materials')!;
  assert.equal(materials.className, 'estimate-line tone-red');
  assert.ok(materials.kind === 'line' && materials.overridden);
  assert.deepEqual(sheet.filter((row) => row.className.includes('tone-')).map((row) => row.key), ['line:materials']);
  const total = sheet.find((row) => row.key === 'total')!;
  assert.ok(total.kind === 'total');
  if (total.kind === 'total') assert.deepEqual([total.costCents, total.chargeCents], [15_000, 16_500]);
});

test('Estimate sheet: all eight columns fit beside the helper pane at a 1280 px window, with room for a page scroll bar', () => {
  // 1280 − 192 sidebar − 288 pane − 2 × 16 gutter − 2 sheet border = 766 px, less a 15 px page scroll bar = 751 px.
  const total = estimateColumns.reduce((sum, column) => sum + column.width, 0);
  assert.ok(total <= 751, `columns take ${total} px`);
  const width = (key: string) => estimateColumns.find((column) => column.key === key)!.width;
  // Measured in the browser at 14 px with 8 px cell padding and a 1 px rule: $9,999,999.99 semibold is 88 px.
  assert.ok(width('cost') >= 88 + 17 && width('charge') >= 88 + 17, 'Cost and Charge hold seven figures without wrapping or cutting');
  assert.ok(width('quantity') >= 52 + 17, 'the Quantity box takes a five-digit number');
});

test('Proposal follows the total in five subsections, with an add row in each typed list until accepted', () => {
  const draft = deriveDraft(template, 'SYN-JOB-1');
  const rows = estimateRows(template, draft);
  const section = estimateSheetRows(rows, draft).slice(rows.length + 1);
  assert.equal(draft.proposal, undefined);
  assert.deepEqual(section.filter((row) => row.kind === 'band').map((row) => [row.name, row.className]), [
    ['Proposal', 'row-band-category'],
    ['Specifications', 'row-band-sub'],
    ['Owner-paid costs', 'row-band-sub'],
    ['Exclusions', 'row-band-sub'],
    ['Owner obligations', 'row-band-sub'],
    ['Proposal attachments', 'row-band-sub'],
  ]);
  assert.deepEqual(section.filter((row) => row.kind === 'proposal-add').map((row) => row.list),
    ['specifications', 'owner_paid', 'exclusions', 'owner_obligations']);
  assert.deepEqual(section.slice(-2).map((row) => row.kind), ['proposal-schedule', 'proposal-plans']);
  assert.ok(estimateSheetRows(rows, draft, true).every((row) => row.kind !== 'proposal-add'));
});

test('Proposal adds, edits and removes by list and ID, keeps exact cents and never changes the contractor charge', () => {
  const draft = setQuantity(deriveDraft(template, 'SYN-JOB-1'), 'exterior-doors', 3);
  const put = (current: typeof draft, list: 'owner_paid' | 'exclusions', id: string, text: string, amount: string) =>
    editProposalRow(current, false, { kind: 'put', list, id, field: { text, amount } });
  const permit = put(draft, 'owner_paid', 'permit', 'Building permit', '500');
  const sameText = put(permit, 'exclusions', 'permit', 'Building permit', '');
  const edited = put(sameText, 'exclusions', 'permit', 'Gutter guards', '150.01');
  const final = put(edited, 'exclusions', 'landscaping', 'Landscaping', '');
  assert.deepEqual(proposalContent(final).ownerPaid, [{ id: 'permit', text: 'Building permit', costCents: 50_000 }]);
  assert.deepEqual(proposalContent(final).exclusions.map((row) => row.costCents), [15_001, null]);
  assert.throws(() => put(final, 'exclusions', 'bad', 'Invalid', '1.001'));
  const sheet = estimateSheetRows(estimateRows(template, final), final, true);
  assert.deepEqual(sheet.filter((row) => row.kind === 'proposal-row').map((row) => row.key),
    ['proposal:row:owner_paid:permit', 'proposal:row:exclusions:permit', 'proposal:row:exclusions:landscaping']);
  const total = sheet.find((row) => row.kind === 'total');
  assert.equal(total?.chargeCents, 170_500);
  const removal = { kind: 'remove', list: 'exclusions', id: 'permit' } as const;
  assert.equal(editProposalRow(final, true, removal), final);
  assert.equal(editProposalRow(final, true, { kind: 'put', list: 'exclusions', id: 'permit', field: { text: 'Change', amount: '0' } }), final);
  const removed = editProposalRow(final, false, removal);
  assert.deepEqual(proposalContent(removed).exclusions.map((row) => row.id), ['landscaping']);
  assert.deepEqual(proposalContent(removed).ownerPaid, proposalContent(final).ownerPaid);
});
