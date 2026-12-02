import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation } from '../../server/operations.ts';
import { proposalContent } from '../estimate/proposal.ts';
import { deriveDraft, estimateRows, estimateTotalLabel, freezeTemplate, readEstimateDraft, setManualCost, setQuantity, type EstimateDraft, type EstimateTableRow, type EstimateTemplate } from '../estimate/model.ts';
import { commitQuantityText, quantityFieldAfterTyping } from '../estimate/quantity-input.ts';
import { grownColumns } from '../grid/layout.ts';
import { editProposalRow, estimateColumns, estimateCostTotal, estimateNarrow, estimatePhoneColumns, estimatePhoneValue, estimateSheetRows as buildSheet, keepPendingItems, lineIdOfKey, lineKey } from './estimate-sheet.ts';

const template = freezeTemplate(JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate);

const estimateSheetRows = (rows: readonly EstimateTableRow[], draft: EstimateDraft, options?: Parameters<typeof buildSheet>[2]) =>
  buildSheet(rows, readEstimateDraft(draft, template), options);

test('Estimate sheet: Code to Helper, nothing sorts, and Quantity is the two-column phone layout’s right slot', () => {
  assert.deepEqual(estimateColumns.map((column) => [column.key, column.title, column.width]), [
    ['code', 'Code', 48], ['item', 'Item', 120], ['lines', 'Lines', 48], ['quantity', 'Qty', 72], ['unit', 'Unit', 80],
    ['unitCost', 'Unit cost', 88], ['cost', 'My cost', 108], ['markup', 'Markup', 88], ['charge', 'Total', 108], ['helper', 'Helper', 96],
  ]);
  assert.ok(estimateColumns.every((column) => column.sortable === false), 'a banded sheet keeps the document order');
  assert.deepEqual(estimateColumns.filter((column) => column.type === 'cents').map((column) => column.key), ['unitCost', 'cost', 'charge']);
  assert.deepEqual(estimateColumns.filter((column) => column.pin === 'left').map((column) => column.key), ['code', 'item']);
  assert.deepEqual([estimateNarrow.main, estimateNarrow.side], ['item', 'quantity']);
  assert.deepEqual(estimatePhoneColumns.filter((column) => column.hidden).map((column) => column.key), ['code', 'lines']);
});

test('Estimate sheet: a dark band per category, its items and the open items’ lines, then the totals row', () => {
  const draft = deriveDraft(template, 'SYN-JOB-1');
  const rows = estimateRows(template, draft);
  assert.ok(estimateSheetRows(rows, draft).every((row) => row.kind !== 'line'), 'each item starts closed');
  const sheet = estimateSheetRows(rows, draft, { open: new Set(['flooring-and-doors']) });
  assert.deepEqual(sheet.slice(0, sheet.findIndex((row) => row.key === 'proposal')).map((row) => [row.key, row.className]), [
    ['band:rough-carpentry', 'row-band-category'],
    ['item:framing', 'row-item'],
    ['band:flooring', 'row-band-category'],
    ['item:flooring-and-doors', 'row-item'],
    ['line:carpet', 'estimate-line'],
    ['line:exterior-doors', 'estimate-line'],
    ['total', 'row-total'],
  ]);
  assert.equal(lineIdOfKey(lineKey('carpet')), 'carpet');
  assert.equal(lineIdOfKey('band:flooring'), null);
  assert.equal(lineIdOfKey('total'), null);
  assert.deepEqual(sheet.flatMap((row) => row.kind === 'band' && row.chargeCents !== undefined ? [[row.name, row.chargeCents]] : []),
    [['0600 — Rough carpentry', 22_000], ['0900 — Flooring', 0]]);
  assert.equal(estimatePhoneValue(sheet.find((row) => row.kind === 'item')!), 'charge');
  assert.equal(estimatePhoneValue(sheet.find((row) => row.kind === 'line')!), 'quantity');
});

test('Estimate sheet: the totals row is the model total; cost sums the lines that have a charge; missing is never zero', () => {
  const draft = deriveDraft(template, 'SYN-JOB-1');
  // Materials 10 × $20.00 = $200.00 cost, $220.00 charge; Carpet $0; Exterior doors has no quantity.
  const partial = estimateSheetRows(estimateRows(template, draft), draft).find((row) => row.key === 'total')!;
  assert.equal(partial.kind, 'total');
  if (partial.kind !== 'total') return;
  assert.equal(partial.chargeCents, 22_000);
  assert.equal(partial.costCents, 20_000);
  assert.equal(partial.markupCents, 2_000);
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

test('Estimate sheet: the manual line and its item are tinted red, and the manual cost is the cost used', () => {
  const draft = setManualCost(deriveDraft(template, 'SYN-JOB-1'), 'materials', 15_000);
  const rows = estimateRows(template, draft);
  const closed = estimateSheetRows(rows, draft).find((row) => row.key === 'item:framing');
  assert.ok(closed?.kind === 'item' && !closed.expanded);
  assert.equal(closed.helperLabel, '1 manual');
  assert.equal(closed.className, 'row-item tone-red');
  const sheet = estimateSheetRows(rows, draft, { open: new Set(['framing']) });
  const materials = sheet.find((row) => row.key === 'line:materials')!;
  assert.equal(materials.className, 'estimate-line tone-red');
  assert.ok(materials.kind === 'line' && materials.overridden);
  assert.deepEqual(sheet.filter((row) => row.className.includes('tone-')).map((row) => row.key), ['item:framing', 'line:materials']);
  const total = sheet.find((row) => row.key === 'total')!;
  assert.ok(total.kind === 'total');
  if (total.kind === 'total') assert.deepEqual([total.costCents, total.chargeCents], [15_000, 16_500]);
});

test('Estimate sheet: the ten columns fit at 1280 px without the helper and at 1440 px beside it', () => {
  const total = estimateColumns.reduce((sum, column) => sum + column.width, 0);
  const fit = (viewport: number, pane: number) => viewport - 192 - pane - 2 * 16 - 2 - 15;
  assert.equal(total, 856);
  assert.ok(total <= fit(1280, 0) && total <= fit(1440, 320));
  assert.ok(total > fit(1280, 288));
  const width = (key: string) => estimateColumns.find((column) => column.key === key)!.width;
  // Measured in the browser at 14 px with 8 px cell padding and a 1 px rule: $9,999,999.99 semibold is 88 px.
  assert.ok(width('cost') >= 88 + 17 && width('charge') >= 88 + 17, 'Cost and Charge hold seven figures without wrapping or cutting');
  assert.ok(width('quantity') >= 52 + 17, 'the Quantity box takes a five-digit number');
});

test('Estimate reserves the desktop scroll gutter so rendering rows cannot change Item growth', () => {
  const css = readFileSync(new URL('./job.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /@media screen and \(min-width: 1000px\) and \(pointer: fine\)\s*\{\s*\.app-content:has\(\.estimate-screen\)\s*\{\s*scrollbar-gutter: stable;/,
    'the desktop scroll container reserves room for the scrollbar before and after rows render');

  for (const [viewport, helper, closedItem, openItem] of [[1280, 288, 303, 120], [1440, 320, 463, 143], [1920, 320, 943, 623]]) {
    const sheet = viewport - 192 - 32 - 15 - 2;
    const closed = grownColumns(estimateColumns, sheet);
    const open = grownColumns(estimateColumns, sheet - helper);
    assert.deepEqual(closed.filter(({ key }) => key !== 'item'), open.filter(({ key }) => key !== 'item'), `${viewport} px: opening the helper preserves all other column widths`);
    assert.equal(closed.find((column) => column.key === 'item')?.width, closedItem);
    assert.equal(open.find((column) => column.key === 'item')?.width, openItem);
  }
});

test('Estimate items require a price, and count a deliberate zero or manual cost without quantity', () => {
  const draft = deriveDraft(template, 'SYN-JOB-1');
  const flooring = (current: EstimateDraft) => {
    const item = estimateSheetRows(estimateRows(template, current), current).find((row) => row.key === 'item:flooring-and-doors');
    assert.ok(item?.kind === 'item');
    return item;
  };
  const pending = flooring(draft);
  assert.equal(pending.pricePending, true);
  assert.equal(pending.helperLabel, 'Needs a quantity');
  assert.deepEqual([pending.costCents, pending.markupCents, pending.chargeCents], [null, null, null]);

  const manual = flooring(setManualCost(draft, 'exterior-doors', 35_005));
  assert.equal(manual.pricePending, false);
  assert.equal(manual.helperLabel, '1 manual');
  assert.deepEqual([manual.lineCount, manual.costCents, manual.markupCents, manual.chargeCents], [2, 35_005, 3_501, 38_506]);
  const zero = flooring(setManualCost(draft, 'exterior-doors', 0));
  assert.equal(zero.pricePending, false);
  assert.deepEqual([zero.costCents, zero.markupCents, zero.chargeCents], [0, 0, 0]);

  const unpriced = setQuantity(draft, 'carpet', null);
  const band = estimateSheetRows(estimateRows(template, unpriced), unpriced).find((row) => row.key === 'band:flooring');
  assert.ok(band?.kind === 'band');
  assert.equal(band.chargeCents, null);
});

test('Close all leaves only items with pending or refused quantity text open', () => {
  const draft = readEstimateDraft(deriveDraft(template, 'SYN-JOB-1'), template);
  const rows = estimateRows(template, draft);
  for (const field of [quantityFieldAfterTyping(1, '2'), commitQuantityText(1, '2.5')]) {
    const open = keepPendingItems(draft, new Set(), { carpet: field, materials: quantityFieldAfterTyping(10, '10') });
    assert.deepEqual([...open], ['flooring-and-doors']);
    assert.deepEqual(estimateSheetRows(rows, draft, { open }).flatMap((row) => row.kind === 'line' ? [row.line.lineId] : []),
      ['carpet', 'exterior-doors']);
  }
});

test('The sheet and estimate.read agree on saved item figures, including a flat estimate read without writes', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-estimate-sheet-'));
  try {
    const store = createJobStore(directory);
    const structured = setManualCost(deriveDraft(template, 'SYN-STRUCTURED'), 'exterior-doors', 0);
    const { categories, items, ...old } = setManualCost(deriveDraft(template, 'SYN-FLAT'), 'materials', 15_000);
    const flat = { ...old, lines: old.lines.map(({ itemId, ...line }) => line) };
    for (const draft of [structured, flat]) {
      const { jobId, templateId } = draft;
      store.createJob(jobId, { jobId, templateId, draft, documents: [],
        customerName: 'Synthetic customer', customerPhone: '', siteLabel: 'Synthetic site' });
      const jobsFile = join(directory, 'jobs.json');
      const before = readFileSync(jobsFile);
      const read = runOperation(store, 'estimate.read', { jobId, revision: 1 }, { kind: 'agent' });
      assert.ok(read.ok);
      const savedDraft = store.readJob(jobId)!.snapshot.draft!;
      const rows = estimateRows(template, savedDraft);
      const sheet = estimateSheetRows(rows, savedDraft);
      const items = sheet.filter((row) => row.kind === 'item');
      const figures = ({ itemId, code, name, costCents, markupCents, chargeCents }: {
        itemId: string; code: string; name: string; costCents: number | null; markupCents: number | null; chargeCents: number | null;
      }) => ({ itemId, code, name, costCents, markupCents, chargeCents });
      assert.deepEqual(items.map(figures), (read.result as { items: (typeof items)[number][] }).items.map(figures));
      assert.equal(sheet.find((row) => row.kind === 'total')?.chargeCents, estimateTotalLabel(rows).cents);
      if (jobId === flat.jobId) {
        assert.deepEqual(items.map(({ itemId, code, lineCount }) => [itemId, code, lineCount]),
          [['materials', '', 1], ['carpet', '', 1], ['exterior-doors', '', 1]]);
        assert.deepEqual(items.map(({ chargeCents }) => chargeCents), [16_500, 0, null]);
      }
      assert.deepEqual(readFileSync(jobsFile), before);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Proposal follows the total in five subsections, with an add row in each typed list until accepted', () => {
  const draft = deriveDraft(template, 'SYN-JOB-1');
  const rows = estimateRows(template, draft);
  const sheet = estimateSheetRows(rows, draft);
  const section = sheet.slice(sheet.findIndex((row) => row.key === 'total') + 1);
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
  assert.ok(estimateSheetRows(rows, draft, { locked: true }).every((row) => row.kind !== 'proposal-add'));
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
  const sheet = estimateSheetRows(estimateRows(template, final), final, { locked: true });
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
