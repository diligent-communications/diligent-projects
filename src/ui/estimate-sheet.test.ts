import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { legacyEstimateForTest } from '../estimate/compatibility-fixture.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation } from '../../server/operations.ts';
import { saveAppSnapshot } from '../../server/estimate-operations.ts';
import { proposalContent, withSavedCustomerFurnished } from '../estimate/proposal.ts';
import { applyEstimateEdit, parseEstimatePercent, parseEstimateUnitCost, siblingPosition, type EstimateEdit } from '../estimate/estimate-input.ts';
import { canonicalJson } from '../jobs/revision.ts';
import { deriveDraft, estimateRows, estimateTotalLabel, formatCents, freezeTemplate, readEstimateDraft, setManualCost, setQuantity, type EstimateDraft, type EstimateTableRow, type EstimateTemplate } from '../estimate/model.ts';
import { commitQuantityText, quantityFieldAfterTyping } from '../estimate/quantity-input.ts';
import { createLayoutVisit, defaultView, grownColumns, viewStore } from '../grid/layout.ts';
import { helperBeside, helperWidth, sidebarWidth, DEFAULT_SHELL_LAYOUT } from '../shell/resize.ts';
import { chooseEstimateSort, contractOrder, editProposalRow, estimateColumns, estimateCostTotal, estimateNarrow, estimatePhoneColumns, estimatePhoneValue, estimateSheetRows as buildSheet, estimateSortOptions, keepPendingItems, lineIdOfKey, lineKey } from './estimate-sheet.ts';
import { jobMoney } from './job-facts.ts';

const template = freezeTemplate(JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate);

const estimateSheetRows = (rows: readonly EstimateTableRow[], draft: EstimateDraft, options?: Parameters<typeof buildSheet>[2]) =>
  buildSheet(rows, readEstimateDraft(draft), options);

test('Estimate sheet: Code to Helper, nothing sorts, and Quantity is the two-column phone layout’s right slot', () => {
  assert.deepEqual(estimateColumns.map((column) => [column.key, column.title, column.width]), [
    ['code', 'Code', 48], ['item', 'Item', 280], ['lines', 'Lines', 48], ['quantity', 'Qty', 72], ['unit', 'Unit', 80],
    ['unitCost', 'Unit cost', 108], ['cost', 'My cost', 108], ['markup', 'Markup', 88], ['tax', 'Tax', 44], ['charge', 'Total', 108], ['helper', 'Helper', 96],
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
  assert.deepEqual(sheet.slice(0, sheet.findIndex((row) => row.key === 'proposal')).filter((row) => row.kind !== 'add').map((row) => [row.key, row.className]), [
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
  assert.deepEqual(sheet.flatMap((row) => row.kind === 'category' ? [[`${row.code} — ${row.name}`, row.totalCents]] : []),
    [['0600 — Rough carpentry', 22_000], ['0900 — Flooring', 0]]);
  assert.equal(estimatePhoneValue(sheet.find((row) => row.kind === 'item')!), 'charge');
  assert.equal(estimatePhoneValue(sheet.find((row) => row.kind === 'line')!), 'quantity');
});

function viewFixture() {
  const item = (id: string, code: string, name: string, ...lines: [string, string, number | null][]) => ({
    id, code, name,
    lines: lines.map(([lineId, lineName, unitCostCents]) => ({ id: lineId, name: lineName, unit: 'each', quantityThousandths: 1_000,
      unitCostCents, markupBps: 0, taxable: true, note: '' })),
  });
  const draft = deriveDraft({ ...template, categories: [
    { id: 'site', name: 'Site', code: '0100', items: [
      item('survey', '0110', 'Survey', ['survey-line', 'Survey stakes', 100_000]),
      item('grade', '0120', 'Grading', ['grade-line', 'Strip topsoil', 200_000]),
    ] },
    { id: 'frame', name: 'Framing', code: '0300', items: [
      item('truss', '0320', 'Trusses', ['truss-line', 'Roof truss package', 700_000], ['hanger-line', 'Hangers', 20_000]),
      item('walls', '0310', 'Walls', ['wall-line', 'Frame walls', 2_712_312]),
      item('steel', '0150', 'Steel', ['steel-line', 'Steel beam', null]),
    ] },
    { id: 'finish', name: 'Finishes', code: '0900', items: [
      item('paint', '0910', 'Paint', ['paint-line', 'Coat walls', 10_000]),
      item('trim', '0920', 'Trim', ['trim-line', 'Fit trim', 10_000]),
      item('door', '0930', 'Doors', ['door-line', 'Hang doors', 0]),
    ] },
  ] }, 'SYN-SHEET-VIEW');
  draft.taxRateBps = 0;
  draft.items.find(({ itemId }) => itemId === 'truss')!.grouped = true;
  return setManualCost(draft, 'hanger-line', 20_000);
}

test('Estimate filter and Show preserve the whole figures, stable line keys, and open state', () => {
  const draft = viewFixture();
  const rows = estimateRows(template, draft);
  const open = new Set(['survey']);
  const full = estimateSheetRows(rows, draft, { open });
  const view = (options: Parameters<typeof buildSheet>[2]) => estimateSheetRows(rows, draft, { open, ...options });
  const trusses = view({ filter: 'TrUsS' });
  assert.deepEqual(trusses.slice(0, 4).map(({ key }) => key), ['band:frame', 'item:truss', 'line:truss-line', 'total']);
  assert.deepEqual(trusses.find(({ key }) => key === 'band:frame'), full.find(({ key }) => key === 'band:frame'));
  assert.deepEqual(trusses.slice(3), full.slice(full.findIndex(({ key }) => key === 'total')));
  assert.equal(trusses.find((row) => row.kind === 'category')?.totalCents, 3_432_312);
  assert.equal(trusses.find((row) => row.kind === 'total')?.totalCents, 3_752_312);
  assert.ok(trusses.find((row) => row.kind === 'item')?.expanded);
  assert.deepEqual(view({ filter: '031' }).filter((row) => row.kind === 'item').map(({ itemId }) => itemId), ['walls']);
  assert.deepEqual(view({ filter: 'HANGERS' }).filter((row) => row.kind === 'line').map(({ key }) => key), ['line:hanger-line']);
  assert.deepEqual(view({}).filter((row) => row.kind === 'line').map(({ key }) => key), ['line:survey-line']);
  assert.deepEqual([...open], ['survey']);
  assert.deepEqual(view({ show: 'Needs a price' }).filter((row) => row.kind === 'item').map(({ itemId }) => itemId), ['steel']);
  assert.deepEqual(view({ show: 'Manual' }).filter((row) => row.kind === 'line').map(({ key }) => key), ['line:hanger-line']);
  const empty = view({ show: 'Manual', filter: 'roof truss' });
  assert.equal(empty.filter((row) => row.kind === 'item').length, 0, '0 of 8 items');
  assert.equal(full.filter((row) => row.kind === 'item').length, 8);
  assert.deepEqual(empty.find((row) => row.kind === 'total'), full.find((row) => row.kind === 'total'));
  assert.deepEqual(view({ filter: 'no match', activeAdd: 'add:item:frame' }).filter((row) => row.kind === 'add').map(({ key }) => key), ['add:item:frame']);
});

test('Each Estimate sort starts ascending, flips on repeat, and Contract order drops direction', () => {
  for (const by of estimateSortOptions.slice(1)) {
    const first = chooseEstimateSort(contractOrder, by);
    const repeat = chooseEstimateSort(first, by);
    assert.deepEqual(first, { by, direction: 'ascending' });
    assert.deepEqual(repeat, { by, direction: 'descending' });
    assert.deepEqual(chooseEstimateSort(repeat, by), first);
    assert.deepEqual(chooseEstimateSort(repeat, 'Contract order'), { by: 'Contract order' });
    const another = by === 'Code' ? 'Item' : 'Code';
    assert.deepEqual(chooseEstimateSort(chooseEstimateSort(repeat, another), by), first);
  }
});

test('Estimate view sort stays inside category bands and leaves saved order, proposal and contract bytes intact', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-estimate-sort-'));
  try {
    const unpriced = viewFixture();
    const { jobId, templateId } = unpriced;
    const store = createJobStore(directory);
    const snapshot = { jobId, templateId, draft: unpriced, documents: [], customerName: 'Synthetic Customer', customerPhone: '', siteLabel: 'Synthetic site' };
    store.createJob(jobId, snapshot);
    const call = (name: string, input = {}) => runOperation(store, name, { jobId, ...input }, { kind: 'agent' });
    const items = (options: Parameters<typeof buildSheet>[2]) => estimateSheetRows(estimateRows(template, unpriced), unpriced, options)
      .filter((row) => row.kind === 'item').map(({ itemId }) => itemId);
    const jobsFile = join(directory, 'jobs.json');
    const before = readFileSync(jobsFile);
    const packet = () => {
      const response = call('preview.read');
      assert.ok(response.ok);
      return canonicalJson(response.result);
    };
    const packetBefore = packet();
    const sort = (by: Parameters<typeof chooseEstimateSort>[1], descending = false) => {
      const first = chooseEstimateSort(contractOrder, by);
      return descending ? chooseEstimateSort(first, by) : first;
    };
    assert.deepEqual(items({ sort: sort('Total') }), ['survey', 'grade', 'truss', 'walls', 'steel', 'door', 'paint', 'trim']);
    assert.deepEqual(items({ sort: sort('Total', true) }), ['grade', 'survey', 'walls', 'truss', 'steel', 'paint', 'trim', 'door']);
    assert.deepEqual(items({ sort: sort('My cost') }).slice(2, 5), ['truss', 'walls', 'steel']);
    assert.deepEqual(items({ sort: sort('My cost', true) }).slice(2, 5), ['walls', 'truss', 'steel']);
    assert.deepEqual(items({ sort: sort('Code') }).slice(2, 5), ['steel', 'walls', 'truss']);
    assert.deepEqual(items({ sort: sort('Code', true) }).slice(2, 5), ['truss', 'walls', 'steel']);
    assert.deepEqual(items({ sort: sort('Item') }).slice(2, 5), ['steel', 'truss', 'walls']);
    assert.deepEqual(items({ sort: sort('Item', true) }).slice(2, 5), ['walls', 'truss', 'steel']);
    assert.deepEqual(items({ sort: sort('Lines') }).slice(2, 5), ['walls', 'steel', 'truss']);
    assert.deepEqual(items({ sort: sort('Lines', true) }).slice(2, 5), ['truss', 'walls', 'steel']);
    assert.deepEqual(items({ sort: contractOrder }), unpriced.items.map(({ itemId }) => itemId));
    assert.deepEqual(items({ sort: sort('Total'), filter: 'walls' }), ['walls', 'paint']);
    const sortedLines = estimateSheetRows(estimateRows(template, unpriced), unpriced, { sort: sort('Total'), open: new Set(['truss']) });
    assert.deepEqual(sortedLines.filter((row) => row.kind === 'line').map(({ key }) => key), ['line:truss-line', 'line:hanger-line']);
    assert.deepEqual(items({ filter: 'truss', show: 'Manual' }), ['truss']);
    assert.deepEqual(readFileSync(jobsFile), before);
    assert.equal(packet(), packetBefore);
    const refused = call('estimate.accept', { requestId: 'unpriced-estimate' });
    assert.ok(!refused.ok);
    assert.equal(refused.error.code, 'estimate_incomplete');
    assert.deepEqual(refused.error.details?.lineIds, ['steel-line']);
    const priced = setManualCost(unpriced, 'steel-line', 42_000);
    const saved = saveAppSnapshot(store, jobId, { baseRevision: 1, opId: 'price-steel', snapshot: { ...snapshot, draft: priced } }, { kind: 'person' });
    assert.equal(saved.status, 'accepted');
    const accepted = call('estimate.accept', { requestId: 'priced-estimate' });
    assert.ok(accepted.ok);
    const { book } = accepted.result as { book: { lines: { itemId: string; group?: { children: { lineId: string }[] } }[] } };
    assert.deepEqual(book.lines.map(({ itemId }) => itemId), unpriced.items.map(({ itemId }) => itemId));
    assert.deepEqual(book.lines.find(({ itemId }) => itemId === 'truss')?.group?.children.map(({ lineId }) => lineId), ['truss-line', 'hanger-line']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('inclusive totals and item ticks are derived from the same draft as estimate.read', () => {
  const starter = deriveDraft(template, 'SYN-TAX-SHEET');
  const priced = applyEstimateEdit(starter, { kind: 'taxRate', value: 840 });
  const open = new Set(['flooring-and-doors']);
  const sheet = (draft: EstimateDraft) => estimateSheetRows(estimateRows(template, draft), draft, { open });
  const ticks = (draft: EstimateDraft) => {
    const row = sheet(draft).find((row) => row.kind === 'item' && row.itemId === 'flooring-and-doors');
    return row?.kind === 'item' ? row.taxableLineCount : null;
  };
  assert.equal(ticks(priced), 2);
  const mixed = applyEstimateEdit(priced, { kind: 'taxable', ids: ['carpet'], value: false });
  assert.equal(ticks(mixed), 1);
  assert.deepEqual(sheet(mixed).flatMap((row) => row.kind === 'line' ? [[row.line.lineId, row.line.taxable]] : []), [
    ['carpet', false], ['exterior-doors', true],
  ]);
  const unticked = applyEstimateEdit(mixed, { kind: 'taxable', ids: ['carpet', 'exterior-doors'], value: false });
  assert.equal(ticks(unticked), 0);
  const total = (draft: EstimateDraft) => {
    const result = sheet(draft).filter((row) => row.className === 'row-total');
    assert.deepEqual(result.map((row) => row.key), ['total']);
    const row = result[0]!;
    assert.equal(row.kind, 'total');
    if (row.kind !== 'total') throw new Error('missing total');
    assert.equal(estimatePhoneValue(row), 'charge');
    return row;
  };
  const mixedTotal = total(mixed);
  assert.deepEqual([mixedTotal.label, mixedTotal.afterMarkupCents, mixedTotal.taxCents, mixedTotal.totalCents],
    ['Partial estimate total (1 incomplete line)', 22_000, 1848, 23_848]);
  const zero = applyEstimateEdit(mixed, { kind: 'taxRate', value: 0 });
  assert.deepEqual([total(zero).taxCents, total(zero).totalCents], [0, 22_000]);
  const unset = total(applyEstimateEdit(zero, { kind: 'taxRate', value: null }));
  assert.deepEqual([unset.taxCents, unset.totalCents], [0, 22_000]);
});

test('the Tax column joins a kept view directly after Markup', () => {
  const saved = new Map<string, string>();
  const storage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); }, removeItem: (key: string) => { saved.delete(key); } };
  const oldColumns = estimateColumns.filter(({ key }) => key !== 'tax');
  const oldView = defaultView('wide', 1000, oldColumns, estimateNarrow);
  viewStore(storage, 'estimate', oldColumns).save({ ...oldView, group: '', filters: [] });
  const newView = createLayoutVisit(() => storage)('estimate', 'wide', estimateColumns, 1000, estimateNarrow).load();
  assert.deepEqual(newView?.columns.map(({ key }) => key), estimateColumns.map(({ key }) => key));
});

test('Estimate sheet: the totals row is the model total; cost sums the lines that have a charge; missing is never zero', () => {
  const draft = deriveDraft(template, 'SYN-JOB-1');
  // Materials 10 × $20.00 = $200.00 cost, $220.00 charge; Carpet $0; Exterior doors has no quantity.
  const partial = estimateSheetRows(estimateRows(template, draft), draft).find((row) => row.key === 'total')!;
  assert.equal(partial.kind, 'total');
  if (partial.kind !== 'total') return;
  assert.equal(partial.totalCents, 22_000);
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
  assert.deepEqual([total.costCents, total.totalCents, total.complete, total.label], [110_000, 121_000, true, 'Estimate total']);
  assert.equal(total.totalCents, estimateTotalLabel(rows).amounts.totalCents, 'the same figure estimate.read gives agents');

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
  if (total.kind === 'total') assert.deepEqual([total.costCents, total.totalCents], [15_000, 16_500]);
});

test('Estimate sheet: all columns fit at 1280 and 1440 px with the overlay and at 1920 px beside the helper', () => {
  const total = (room: number) => grownColumns(estimateColumns, room).reduce((sum, column) => sum + column.width, 0);
  assert.equal(estimateColumns.reduce((sum, column) => sum + column.width, 0), 1080);
  for (const room of [1039, 1199, 1359]) assert.equal(total(room), room, `columns fit the ${room} px sheet`);
  assert.ok(total(751) > 751, 'when the floors cannot fit, only the sheet scrolls');
  const width = (key: string) => estimateColumns.find((column) => column.key === key)!.width;
  // Measured in the browser at 14 px with 8 px cell padding and a 1 px rule: $9,999,999.99 semibold is 88 px.
  assert.ok(width('cost') >= 88 + 17 && width('charge') >= 88 + 17, 'Cost and Charge hold seven figures without wrapping or cutting');
  assert.equal(width('unitCost'), width('cost'), 'Unit cost has room for the full six-figure amount and editor inset');
  assert.ok(width('quantity') >= 52 + 17, 'the Quantity box takes a five-digit number');
});

test('the six-figure Unit cost fits its 108 px column with room for the cell and editor insets', () => {
  const amount = formatCents(14_865_000);
  assert.equal(amount, '$148,650.00');
  const readCss = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const tokens = readCss('../design/tokens.css');
  assert.match(readCss('../design/grid-vars.css'), /--dg-cell-inline-padding: var\(--base-size-8\)/);
  assert.match(readCss('../design/sheet.css'), /\.sheet-grid \.cell-edit input \{[^}]*padding: 0 var\(--base-size-6\);[^}]*border: var\(--borderWidth-thin\)/);
  const px = (token: string) => {
    const value = new RegExp(`--${token}: ([\\d.]+)rem;`).exec(tokens)?.[1];
    assert.ok(value, token);
    return Number(value) * 16;
  };
  assert.equal(px('base-text-size-sm'), 14);
  // BrowserOS measured the sample at 74 px in the 14 px desktop editor.
  const sampleWidth = 74;
  const chrome = 2 * px('base-size-8') + 2 * px('base-size-6') + 3 * px('borderWidth-thin');
  for (const room of [881, 1039, 1201, 1361, 1681]) {
    const unitCost = grownColumns(estimateColumns, room).find(({ key }) => key === 'unitCost')!;
    assert.equal(unitCost.width, 108);
    assert.ok(unitCost.width - chrome >= sampleWidth, `${amount} fits at a sheet width of ${room} px`);
  }
});

test('Estimate reserves the desktop scroll gutter so rendering rows cannot change Item growth', () => {
  const css = readFileSync(new URL('./job.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /@media screen and \(min-width: 1000px\) and \(pointer: fine\)\s*\{\s*\.app-content:has\(\.estimate-screen\)\s*\{\s*scrollbar-gutter: stable;/,
    'the desktop scroll container reserves room for the scrollbar before and after rows render');

  for (const [viewport, closedItem, openItem] of [[1280, 280, 280], [1440, 399, 399], [1920, 879, 559]]) {
    const sidebar = sidebarWidth(DEFAULT_SHELL_LAYOUT);
    const helper = helperWidth(DEFAULT_SHELL_LAYOUT, viewport);
    const sheet = viewport - sidebar - 32 - 15 - 2;
    const closed = grownColumns(estimateColumns, sheet);
    const open = grownColumns(estimateColumns, sheet - (helperBeside(viewport, viewport, sidebar, helper, 15) ? helper : 0));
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
  assert.deepEqual([pending.costCents, pending.markupCents, pending.totalCents], [null, null, 0]);

  const manual = flooring(setManualCost(draft, 'exterior-doors', 35_005));
  assert.equal(manual.pricePending, false);
  assert.equal(manual.helperLabel, '1 manual');
  assert.deepEqual([manual.lineCount, manual.costCents, manual.markupCents, manual.totalCents], [2, 35_005, 3_501, 38_506]);
  const zero = flooring(setManualCost(draft, 'exterior-doors', 0));
  assert.equal(zero.pricePending, false);
  assert.deepEqual([zero.costCents, zero.markupCents, zero.totalCents], [0, 0, 0]);

  const unpriced = setQuantity(draft, 'carpet', null);
  const band = estimateSheetRows(estimateRows(template, unpriced), unpriced).find((row) => row.key === 'band:flooring');
  assert.ok(band?.kind === 'category');
  assert.equal(band.totalCents, null);
});

test('Close all leaves only items with pending or refused quantity text open', () => {
  const draft = deriveDraft(template, 'SYN-JOB-1');
  const rows = estimateRows(template, draft);
  for (const field of [quantityFieldAfterTyping(1000, '2'), commitQuantityText(1000, '2.5001')]) {
    const open = keepPendingItems(draft, new Set(), { carpet: field, materials: quantityFieldAfterTyping(10000, '10') });
    assert.deepEqual([...open], ['flooring-and-doors']);
    assert.deepEqual(estimateSheetRows(rows, draft, { open }).flatMap((row) => row.kind === 'line' ? [row.line.lineId] : []),
      ['carpet', 'exterior-doors']);
  }
});

test('inline add rows follow their parents, including empty parents, and disappear when accepted', () => {
  let draft: EstimateDraft = deriveDraft(template, 'SYN-ADDS');
  draft = applyEstimateEdit(draft, { kind: 'putCategory', entry: { categoryId: 'empty', name: 'Empty' } });
  draft = applyEstimateEdit(draft, { kind: 'putItem', entry: { itemId: 'no-lines', categoryId: 'rough-carpentry', name: 'No lines' } });
  const rows = estimateRows(template, draft);
  const open = new Set(['framing', 'no-lines']);
  assert.deepEqual(estimateSheetRows(rows, draft, { open }).filter((row) => row.kind === 'add').map((row) => row.key), [
    'add:line:framing', 'add:line:no-lines', 'add:item:rough-carpentry', 'add:item:flooring', 'add:item:empty', 'add:category',
  ]);
  assert.ok(estimateSheetRows(rows, draft, { locked: true, open }).every((row) => row.kind !== 'add'));
  const empty = estimateSheetRows(rows, draft, { open }).find((row) => row.key === 'item:no-lines');
  assert.ok(empty?.kind === 'item' && empty.pricePending);
});

test('sheet typing preserves refused text, accepts decimal quantity and distinguishes no cost from zero', () => {
  for (const [text, value] of [['12.5', 12500], ['0.125', 125], ['3', 3000], ['', null]] as const) {
    const field = commitQuantityText(1000, text);
    assert.equal(field.accepted, true);
    assert.equal(field.quantity, value);
  }
  for (const text of ['1.2345', '1,5', 'letters']) {
    const field = commitQuantityText(1000, text);
    assert.equal(field.accepted, false);
    assert.equal(field.text, text);
  }
  assert.equal(parseEstimateUnitCost(''), null);
  assert.equal(parseEstimateUnitCost('0'), 0);
  assert.equal(parseEstimateUnitCost('$1,234.12'), 123412);
  assert.throws(() => parseEstimateUnitCost('1.001'));
  assert.equal(parseEstimatePercent(''), null);
  assert.equal(parseEstimatePercent('10.05'), 1005);
  assert.throws(() => parseEstimatePercent('10.051'));

  const original = setQuantity(deriveDraft(template, 'SYN-PENDING'), 'exterior-doors', 3);
  const change = (unitCostCents: number | null) => {
    const draft = applyEstimateEdit(original, { kind: 'putLine', entry: { lineId: 'exterior-doors', unitCostCents, markupBps: null } });
    const rows = estimateSheetRows(estimateRows(template, draft), draft, { open: new Set(['flooring-and-doors']) });
    const line = rows.find((row) => row.key === 'line:exterior-doors');
    const item = rows.find((row) => row.key === 'item:flooring-and-doors');
    assert.ok(line?.kind === 'line' && item?.kind === 'item');
    assert.equal(line.lineMarkupBps, null);
    assert.equal(line.defaultMarkupBps, 1000);
    return [line.line.projection.chargeBeforeTaxCents, item.pricePending];
  };
  assert.deepEqual(change(null), [null, true]);
  assert.deepEqual(change(0), [0, false]);
});

test('Alt+Up and Alt+Down stop at the edges and choose the adjacent sibling position', () => {
  const siblings = ['first', 'middle', 'last'];
  assert.equal(siblingPosition(siblings, 'first', -1), undefined);
  assert.equal(siblingPosition(siblings, 'last', 1), undefined);
  assert.equal(siblingPosition(siblings, 'middle', -1), 'first');
  assert.equal(siblingPosition(siblings, 'first', 1), 'last');
  assert.equal(siblingPosition(siblings, 'middle', 1), null);
});

test('catalog mutations and the Estimate sheet result save the same draft and totals at each revision', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-estimate-edit-'));
  try {
    const store = createJobStore(directory);
    const appStore = createJobStore(join(directory, 'app'));
    const jobId = 'SYN-ESTIMATE-PARITY';
    let draft: EstimateDraft = deriveDraft(template, jobId);
    const initial = { jobId, templateId: draft.templateId, draft, documents: [],
      customerName: 'Synthetic customer', customerPhone: '', siteLabel: 'Synthetic site' };
    store.createJob(jobId, initial);
    appStore.createJob(jobId, initial);
    const edits: Array<[EstimateEdit, string, Record<string, unknown>]> = [
      [{ kind: 'putCategory', entry: { categoryId: 'test', name: 'Test', code: '001' } }, 'put_category', { categoryId: 'test', name: 'Test', code: '001' }],
      [{ kind: 'putCategory', entry: { categoryId: 'test', code: '002' } }, 'put_category', { categoryId: 'test', code: '002' }],
      [{ kind: 'renameCategory', id: 'test', name: 'Revised' }, 'rename_category', { categoryId: 'test', name: 'Revised' }],
      [{ kind: 'moveCategory', id: 'test', before: 'flooring' }, 'move_category', { categoryId: 'test', beforeCategoryId: 'flooring' }],
      [{ kind: 'putItem', entry: { itemId: 'test-item', categoryId: 'test', name: 'Item' } }, 'put_item', { itemId: 'test-item', categoryId: 'test', name: 'Item' }],
      [{ kind: 'putItem', entry: { itemId: 'test-item', code: '100' } }, 'put_item', { itemId: 'test-item', code: '100' }],
      [{ kind: 'renameItem', id: 'test-item', name: 'Revised item' }, 'rename_item', { itemId: 'test-item', name: 'Revised item' }],
      [{ kind: 'moveItem', id: 'test-item', parent: 'flooring', before: 'flooring-and-doors' }, 'move_item', { itemId: 'test-item', categoryId: 'flooring', beforeItemId: 'flooring-and-doors' }],
      [{ kind: 'putLine', entry: { lineId: 'test-line', itemId: 'test-item', name: 'Charge' } }, 'put_line', { lineId: 'test-line', itemId: 'test-item', name: 'Charge' }],
      [{ kind: 'quantity', id: 'test-line', value: 125 }, 'set_quantity', { lineId: 'test-line', quantityThousandths: 125 }],
      [{ kind: 'putLine', entry: { lineId: 'test-line', unit: 'lf', unitCostCents: 99, markupBps: 1250 } }, 'put_line', { lineId: 'test-line', unit: 'lf', unitCostCents: 99, markupBps: 1250 }],
      [{ kind: 'renameLine', id: 'test-line', name: 'Revised charge' }, 'rename_line', { lineId: 'test-line', name: 'Revised charge' }],
      [{ kind: 'defaultMarkup', value: 875 }, 'set_default_markup', { markupBps: 875 }],
      [{ kind: 'manual', id: 'test-line', value: 0 }, 'set_manual_cost', { lineId: 'test-line', manualCostCents: 0 }],
      [{ kind: 'putLine', entry: { lineId: 'test-line', markupBps: null } }, 'put_line', { lineId: 'test-line', markupBps: null }],
      [{ kind: 'reconnect', id: 'test-line' }, 'reconnect', { lineId: 'test-line' }],
      [{ kind: 'moveLine', id: 'test-line', parent: 'framing', before: 'materials' }, 'move_line', { lineId: 'test-line', itemId: 'framing', beforeLineId: 'materials' }],
      [{ kind: 'removeLine', id: 'test-line' }, 'remove_line', { lineId: 'test-line' }],
      [{ kind: 'removeItem', id: 'test-item' }, 'remove_item', { itemId: 'test-item' }],
      [{ kind: 'removeCategory', id: 'test' }, 'remove_category', { categoryId: 'test' }],
    ];
    let baseRevision = 1;
    for (const [edit, name, input] of edits) {
      draft = applyEstimateEdit(draft, edit);
      const result = runOperation(store, `estimate.${name}`, { jobId, baseRevision, requestId: `req-${baseRevision}`, ...input }, { kind: 'agent' });
      assert.ok(result.ok, JSON.stringify(result));
      const appResult = saveAppSnapshot(appStore, jobId, { baseRevision, opId: `sheet-${baseRevision}`, snapshot: { ...initial, draft } }, { kind: 'person' });
      assert.equal(appResult.status, 'accepted');
      const saved = store.readJob(jobId)!;
      assert.equal(saved.revision, ++baseRevision);
      assert.equal(canonicalJson(saved.snapshot), canonicalJson(appStore.readJob(jobId)!.snapshot), name);
      const read = runOperation(store, 'estimate.read', { jobId, revision: baseRevision }, { kind: 'agent' });
      assert.ok(read.ok);
      const rows = estimateSheetRows(estimateRows(template, draft), draft);
      const items = rows.filter((row) => row.kind === 'item');
      const figures = (entries: typeof items) => Object.fromEntries(entries.map(({ itemId, costCents, markupCents, totalCents }) =>
        [itemId, [costCents, markupCents, totalCents]]));
      const fromRead = (read.result as { items: (Omit<(typeof items)[number], 'totalCents'> & { amounts: { totalCents: number | null } })[] }).items;
      assert.deepEqual(figures(items), figures(fromRead.map((item) => ({ ...item, totalCents: item.amounts.totalCents }))));
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a confirmed three-line item removal writes one revision and removes exactly four entries', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-estimate-remove-'));
  try {
    const store = createJobStore(directory);
    const jobId = 'SYN-REMOVE-ITEM';
    let draft = readEstimateDraft(deriveDraft(template, jobId));
    for (const id of ['second', 'third']) {
      draft = readEstimateDraft(applyEstimateEdit(draft, { kind: 'putLine', entry: { lineId: id, itemId: 'framing', name: id } }));
    }
    const before = { jobId, templateId: draft.templateId, draft, documents: [],
      customerName: 'Synthetic customer', customerPhone: '', siteLabel: 'Synthetic site' };
    store.createJob(jobId, before);
    const after = readEstimateDraft(applyEstimateEdit(draft, { kind: 'removeItem', id: 'framing' }));
    assert.equal(saveAppSnapshot(store, jobId, { opId: 'confirm-remove', baseRevision: 1, snapshot: { ...before, draft: after } }, { kind: 'person' }).status, 'accepted');
    assert.equal(store.readJob(jobId)!.revision, 2);
    assert.deepEqual(after.items, draft.items.filter(({ itemId }) => itemId !== 'framing'));
    assert.equal(draft.lines.length - after.lines.length, 3);
    assert.deepEqual(after.lines, draft.lines.filter(({ itemId }) => itemId !== 'framing'));
    assert.deepEqual(store.readRevision(jobId, 1)?.snapshot, before);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('The sheet and estimate.read agree on saved item figures, including a flat estimate read without writes', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-estimate-sheet-'));
  try {
    const store = createJobStore(directory);
    const structured = setManualCost(deriveDraft(template, 'SYN-STRUCTURED'), 'exterior-doors', 0);
    const flat = legacyEstimateForTest(setManualCost(deriveDraft(template, 'SYN-FLAT'), 'materials', 15_000));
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
      const figures = ({ itemId, code, name, costCents, markupCents, totalCents }: {
        itemId: string; code: string; name: string; costCents: number | null; markupCents: number | null; totalCents: number | null;
      }) => ({ itemId, code, name, costCents, markupCents, totalCents });
      const fromRead = (read.result as { items: (Omit<(typeof items)[number], 'totalCents'> & { amounts: { totalCents: number | null } })[] }).items;
      assert.deepEqual(items.map(figures), fromRead.map((item) => figures({ ...item, totalCents: item.amounts.totalCents })));
      assert.equal(sheet.find((row) => row.kind === 'total')?.totalCents, estimateTotalLabel(rows).amounts.totalCents);
      if (jobId === flat.jobId) {
        assert.deepEqual(items.map(({ itemId, code, lineCount }) => [itemId, code, lineCount]),
          [['materials', '', 1], ['carpet', '', 1], ['exterior-doors', '', 1]]);
        assert.deepEqual(items.map(({ totalCents }) => totalCents), [16_500, 0, null]);
      }
      assert.deepEqual(readFileSync(jobsFile), before);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Proposal follows the total in six subsections, with an add row in each typed list until accepted', () => {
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
    ['Customer to furnish', 'row-band-sub'],
    ['Owner obligations', 'row-band-sub'],
    ['Proposal attachments', 'row-band-sub'],
  ]);
  assert.deepEqual(section.filter((row) => row.kind === 'proposal-add').map((row) => row.list),
    ['specifications', 'owner_paid', 'exclusions', 'customer_furnished', 'owner_obligations']);
  assert.deepEqual(section.slice(-2).map((row) => row.kind), ['proposal-schedule', 'proposal-plans']);
  assert.ok(estimateSheetRows(rows, draft, { locked: true }).every((row) => row.kind !== 'proposal-add'));
});

test('Proposal adds, edits and removes by list and ID, keeps exact cents and never changes the contractor charge', () => {
  const draft = setQuantity(deriveDraft(template, 'SYN-JOB-1'), 'exterior-doors', 3);
  const put = (current: EstimateDraft, list: 'owner_paid' | 'exclusions', id: string, text: string, amount: string) =>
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
  assert.equal(total?.totalCents, 170_500);
  const removal = { kind: 'remove', list: 'exclusions', id: 'permit' } as const;
  assert.equal(editProposalRow(final, true, removal), final);
  assert.equal(editProposalRow(final, true, { kind: 'put', list: 'exclusions', id: 'permit', field: { text: 'Change', amount: '0' } }), final);
  const removed = editProposalRow(final, false, removal);
  assert.deepEqual(proposalContent(removed).exclusions.map((row) => row.id), ['landscaping']);
  assert.deepEqual(proposalContent(removed).ownerPaid, proposalContent(final).ownerPaid);
});

test('Customer to furnish edits inline as text only, beside unchanged owner-paid and exclusion amounts', () => {
  const draft = setQuantity(deriveDraft(template, 'SYN-JOB-1'), 'exterior-doors', 3);
  const put = (current: EstimateDraft, list: 'owner_paid' | 'exclusions' | 'customer_furnished', id: string, text: string, amount = '') =>
    editProposalRow(current, false, { kind: 'put', list, id, field: { text, amount } });
  const priced = put(put(draft, 'owner_paid', 'permit', 'Building permit', '0'), 'exclusions', 'guards', 'Gutter guards');
  const added = put(put(priced, 'customer_furnished', 'tile', ' Floor tile '), 'customer_furnished', 'fixtures', 'Light fixtures', '25');
  assert.deepEqual(proposalContent(added).customerFurnished, [{ id: 'tile', text: 'Floor tile' }, { id: 'fixtures', text: 'Light fixtures' }]);
  const edited = put(added, 'customer_furnished', 'tile', 'Floor tile, selected by the customer');
  assert.deepEqual(proposalContent(edited).customerFurnished?.map(({ id }) => id), ['tile', 'fixtures']);
  assert.deepEqual(proposalContent(edited).ownerPaid, [{ id: 'permit', text: 'Building permit', costCents: 0 }]);
  assert.deepEqual(proposalContent(edited).exclusions, [{ id: 'guards', text: 'Gutter guards', costCents: null }]);
  const sheetOf = (current: EstimateDraft, locked = false) => buildSheet(estimateRows(template, current), readEstimateDraft(current), { locked });
  const rows = sheetOf(edited);
  const band = rows.findIndex((row) => row.key === 'proposal:band:customer_furnished');
  assert.deepEqual(rows.slice(band + 1, band + 4).map((row) => [row.kind, row.key]), [
    ['proposal-row', 'proposal:row:customer_furnished:tile'],
    ['proposal-row', 'proposal:row:customer_furnished:fixtures'],
    ['proposal-add', 'proposal:add:customer_furnished'],
  ]);
  const furnishedRows = rows.flatMap((row) => row.kind === 'proposal-row' && row.list === 'customer_furnished' ? [row] : []);
  assert.equal(furnishedRows.length, 2);
  assert.ok(furnishedRows.every((row) => !row.hasCost && !('costCents' in row.row)));
  assert.equal(rows.find((row) => row.kind === 'total')?.totalCents, sheetOf(priced).find((row) => row.kind === 'total')?.totalCents);
  const removal = { kind: 'remove', list: 'customer_furnished', id: 'tile' } as const;
  assert.equal(editProposalRow(edited, true, removal), edited);
  assert.equal(editProposalRow(edited, true, { kind: 'put', list: 'customer_furnished', id: 'tile', field: { text: 'Changed', amount: '' } }), edited);
  assert.ok(!sheetOf(edited, true).some((row) => row.key === 'proposal:add:customer_furnished'));
  const cleared = editProposalRow(editProposalRow(edited, false, removal), false, { kind: 'remove', list: 'customer_furnished', id: 'fixtures' });
  assert.deepEqual(cleared.proposal?.customerFurnished, []);
  assert.deepEqual(proposalContent(cleared).ownerPaid, proposalContent(edited).ownerPaid);
  // A proposal saved before the list existed reads it as empty and keeps it absent until a row is added.
  const { customerFurnished: _rows, ...legacy } = priced.proposal!;
  const older = { ...priced, proposal: legacy };
  assert.equal(sheetOf(older).filter((row) => row.kind === 'proposal-row' && row.list === 'customer_furnished').length, 0);
  assert.equal(Object.hasOwn(put(older, 'exclusions', 'paint', 'Paint').proposal!, 'customerFurnished'), false);
  assert.deepEqual(put(older, 'customer_furnished', 'tile', 'Floor tile').proposal?.customerFurnished, [{ id: 'tile', text: 'Floor tile' }]);
  // Saved rows fill only an absent list: a known list, including a deliberate clear, is never replaced.
  const savedRows = [{ id: 'saved', text: 'Saved row' }];
  assert.deepEqual(withSavedCustomerFurnished(older, savedRows).proposal?.customerFurnished, savedRows);
  assert.equal(withSavedCustomerFurnished(cleared, savedRows), cleared);
  assert.equal(withSavedCustomerFurnished(edited, savedRows), edited);
  assert.deepEqual(proposalContent(draft).customerFurnished, []);
});

test('Allowance items carry their explicit flag on the Estimate sheet without changing item or estimate totals', () => {
  const base = setQuantity(deriveDraft(template, 'SYN-JOB-1'), 'exterior-doors', 2);
  const marked = applyEstimateEdit(base, { kind: 'putItem', entry: { itemId: 'framing', allowance: true } });
  const baseSheet = buildSheet(estimateRows(template, base), readEstimateDraft(base));
  const markedSheet = buildSheet(estimateRows(template, marked), readEstimateDraft(marked));
  const item = markedSheet.find((row) => row.key === 'item:framing');
  const other = markedSheet.find((row) => row.key === 'item:flooring-and-doors');
  assert.ok(item?.kind === 'item' && other?.kind === 'item');
  assert.equal(item.allowance, true);
  assert.equal(other.allowance, undefined);
  const markedTotal = markedSheet.find((row) => row.kind === 'total');
  const baseTotal = baseSheet.find((row) => row.kind === 'total');
  assert.ok(markedTotal?.kind === 'total' && baseTotal?.kind === 'total');
  assert.equal(markedTotal.totalCents, baseTotal.totalCents);
  const renamed = applyEstimateEdit(marked, { kind: 'renameItem', id: 'framing', name: 'Renamed framing' });
  assert.equal(readEstimateDraft(renamed).items.find(({ itemId }) => itemId === 'framing')?.allowance, true);
  const cleared = applyEstimateEdit(renamed, { kind: 'putItem', entry: { itemId: 'framing', allowance: false } });
  assert.equal(readEstimateDraft(cleared).items.find(({ itemId }) => itemId === 'framing')?.allowance, false);
});

test('A 0-line allowance keeps the sheet category, total, and job money partial until a line is entered (including $0.00)', () => {
  const priced = setQuantity(deriveDraft(template, 'SYN-JOB-ALLOW-0'), 'exterior-doors', 2);
  const withEmptyAllowance = applyEstimateEdit(priced, {
    kind: 'putItem',
    entry: { itemId: 'tile-allowance', categoryId: 'flooring', code: '0930', name: 'Tile Allowance', allowance: true },
  });
  const pendingSheet = buildSheet(estimateRows(template, withEmptyAllowance), readEstimateDraft(withEmptyAllowance));
  const pendingItem = pendingSheet.find((row) => row.key === 'item:tile-allowance');
  const pendingCategory = pendingSheet.find((row) => row.key === 'band:flooring');
  const pendingTotal = pendingSheet.find((row) => row.key === 'total');
  assert.ok(pendingItem?.kind === 'item' && pendingCategory?.kind === 'category' && pendingTotal?.kind === 'total');
  assert.equal(pendingItem.allowance, true);
  assert.equal(pendingItem.pricePending, true);
  assert.equal(pendingItem.totalCents, null);
  assert.equal(pendingCategory.partial, true);
  assert.equal(pendingTotal.complete, false);
  assert.equal(pendingTotal.label, 'Partial estimate total (1 pending allowance)');
  const snapshotOf = (draft: EstimateDraft) => ({
    jobId: 'SYN-JOB-ALLOW-0', customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '', templateId: template.id, draft, documents: [],
  });
  const pendingMoney = jobMoney(snapshotOf(withEmptyAllowance), { kind: 'prospect' }, 'prospect');
  assert.equal(pendingMoney.kind, 'estimate');
  assert.equal(pendingMoney.partial, true);
  assert.equal(pendingMoney.cents, pendingTotal.totalCents);

  const withZeroLine = applyEstimateEdit(withEmptyAllowance, {
    kind: 'putLine',
    entry: {
      lineId: 'tile-zero', itemId: 'tile-allowance', name: 'Known zero allowance', unit: 'lot',
      quantityThousandths: 1000, unitCostCents: 0, markupBps: 0, taxable: true,
    },
  });
  const completeSheet = buildSheet(estimateRows(template, withZeroLine), readEstimateDraft(withZeroLine));
  const completeItem = completeSheet.find((row) => row.key === 'item:tile-allowance');
  const completeCategory = completeSheet.find((row) => row.key === 'band:flooring');
  const completeTotal = completeSheet.find((row) => row.key === 'total');
  assert.ok(completeItem?.kind === 'item' && completeCategory?.kind === 'category' && completeTotal?.kind === 'total');
  assert.equal(completeItem.pricePending, false);
  assert.equal(completeItem.totalCents, 0);
  assert.equal(completeCategory.partial, false);
  assert.equal(completeTotal.complete, true);
  assert.equal(completeTotal.label, 'Estimate total');
  const completeMoney = jobMoney(snapshotOf(withZeroLine), { kind: 'prospect' }, 'prospect');
  assert.equal(completeMoney.kind, 'estimate');
  assert.equal(completeMoney.partial, false);
  assert.equal(completeMoney.cents, completeTotal.totalCents);
});
