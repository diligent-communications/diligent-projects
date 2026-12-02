import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  calculationText,
  chargeBeforeTaxCents,
  deriveDraft,
  estimateRows,
  estimateTotalLabel,
  EstimateInputError,
  freezeTemplate,
  lineById,
  parseManualCostCents,
  projectLine,
  putLine,
  readEstimateDraft,
  reconnect,
  setManualCost,
  setQuantity,
  type EstimateTemplate,
} from './model.ts';

import { legacyEstimateForTest } from './compatibility-fixture.ts';

const templateUrl = new URL('./template.json', import.meta.url);

function loadTemplate() {
  const bytes = readFileSync(templateUrl);
  const template = freezeTemplate(JSON.parse(bytes.toString('utf8')) as EstimateTemplate);
  return { bytes, template };
}

test('proved estimate cases stay exact and the template is unchanged', () => {
  const loaded = loadTemplate();
  const hashBefore = createHash('sha256').update(loaded.bytes).digest('hex');
  const template = loaded.template;
  assert.equal(template.id, 'rough-bid-starter');
  assert.throws(() => {
    template.categories[0]!.items[0]!.lines[0]!.quantityThousandths = 99000;
  }, TypeError);

  let draft = deriveDraft(template, 'SYN-EST-1');
  let view = projectLine(draft.lines[0]!, template.defaultMarkupBps);
  assert.equal(view.quantityThousandths, 10000);
  assert.equal(view.proposedCostCents, 20000);
  assert.equal(view.usedCostCents, 20000);
  assert.equal(view.chargeBeforeTaxCents, 22000);
  assert.equal(view.link, 'calculated');
  assert.equal(view.manualCostCents, null);
  assert.equal(view.taxApplied, false);

  draft = setManualCost(draft, 'materials', 23000);
  draft = setQuantity(draft, 'materials', 12);
  view = projectLine(draft.lines[0]!, template.defaultMarkupBps);
  assert.equal(view.proposedCostCents, 24000);
  assert.equal(view.usedCostCents, 23000);
  assert.equal(view.chargeBeforeTaxCents, 25300);
  assert.equal(view.link, 'overridden');
  assert.equal(view.manualCostCents, 23000);

  draft = reconnect(draft, 'materials');
  view = projectLine(draft.lines[0]!, template.defaultMarkupBps);
  assert.equal(view.link, 'calculated');
  assert.equal(view.manualCostCents, 23000);
  assert.equal(view.usedCostCents, 24000);
  assert.equal(view.chargeBeforeTaxCents, 26400);

  const second = deriveDraft(template, 'SYN-EST-2');
  assert.equal(second.lines[0]!.quantityThousandths, 10000);
  assert.equal(second.lines[0]!.manualCostCents, null);
  assert.equal(projectLine(second.lines[0]!, template.defaultMarkupBps).usedCostCents, 20000);
  assert.notEqual(second, draft);

  const hashAfter = createHash('sha256').update(readFileSync(templateUrl)).digest('hex');
  assert.equal(hashAfter, hashBefore);
  assert.equal(template.categories[0]!.items[0]!.lines[0]!.quantityThousandths, 10000);

  const zero = projectLine(setManualCost(deriveDraft(template, 'SYN-EST-1'), 'materials', 0).lines[0]!, template.defaultMarkupBps);
  assert.equal(zero.link, 'overridden');
  assert.equal(zero.manualCostCents, 0);
  assert.equal(zero.usedCostCents, 0);
  assert.equal(zero.proposedCostCents, 20000);
  assert.notEqual(zero.usedCostCents, null);

  const missing = projectLine(setQuantity(deriveDraft(template, 'SYN-EST-1'), 'materials', null).lines[0]!, template.defaultMarkupBps);
  assert.equal(missing.quantityStatus, 'missing');
  assert.equal(missing.usedCostCents, null);
  assert.equal(missing.chargeBeforeTaxCents, null);
  assert.equal(missing.chargeStatus, 'missing');

  assert.equal(chargeBeforeTaxCents(1, 1000), 1);
  assert.equal(chargeBeforeTaxCents(23005, 1000), 25306);

  const uneven = projectLine({
    ...deriveDraft(template, 'SYN-EST-1').lines[0]!,
    quantityThousandths: 1000,
    unitCostCents: 1,
    manualCostCents: null,
    link: 'calculated',
  }, template.defaultMarkupBps);
  assert.equal(uneven.usedCostCents, 1);
  assert.equal(uneven.chargeBeforeTaxCents, 1);
  assert.equal(uneven.chargeStatus, 'ready');
});

test('a $230.05 manual cost at 10% markup rounds half-up and stays priced', () => {
  const { template } = loadTemplate();
  const draft = setManualCost(deriveDraft(template, 'SYN-EST-1'), 'materials', 23005);
  const view = projectLine(draft.lines[0]!, template.defaultMarkupBps);
  assert.equal(view.usedCostCents, 23005);
  assert.equal(view.chargeBeforeTaxCents, 25306);
  assert.equal(view.chargeStatus, 'ready');
});

test('template additions and reordering do not reject a saved draft', () => {
  const { template } = loadTemplate();
  const draft = deriveDraft(template, 'SYN-EST-1');
  const reordered = freezeTemplate({
    ...template,
    categories: [...template.categories].reverse().map((category) => ({
      ...category,
      items: [...category.items].reverse().map((item) => ({ ...item, lines: [...item.lines].reverse() })),
    })),
  });
  assert.doesNotThrow(() => estimateRows(reordered, draft));
  const added = freezeTemplate({
    ...template,
    categories: template.categories.map((category, index) => index === 0
      ? {
        ...category,
        items: category.items.map((item) => ({
          ...item,
          lines: [...item.lines, {
            id: 'sample-added',
            name: 'Sample added line',
            unit: 'each',
            quantityThousandths: 1000,
            unitCostCents: 100,
            markupBps: 1000,
            taxable: true,
            note: 'Added after the draft was saved.',
          }],
        })),
      }
      : category),
  });
  const rows = estimateRows(added, draft);
  // A started estimate is independent of later template edits: the added line is not shown and not counted.
  assert.equal(lineById(rows, 'sample-added'), null);
  assert.deepEqual(rows.filter((row) => row.kind === 'line').map((row) => row.kind === 'line' && row.lineId), draft.lines.map((line) => line.lineId));
  assert.deepEqual(estimateTotalLabel(rows), estimateTotalLabel(estimateRows(template, draft)));
  // A structured estimate keeps its own names even when its template drops that category.
  const renamed = freezeTemplate({ ...template, categories: template.categories.slice(1) });
  const firstCategory = draft.lines[0]!.categoryId;
  const header = estimateRows(renamed, draft).find((row) => row.kind === 'category' && row.categoryId === firstCategory);
  assert.equal(header?.kind === 'category' ? header.name : null, template.categories[0]!.name);
});

test('a flat estimate reads in saved order with one item per line and every figure intact', () => {
  const { template } = loadTemplate();
  const started = legacyEstimateForTest(setManualCost(deriveDraft(template, 'SYN-OLD'), 'materials', 23005));
  const flatLines = started.lines;
  const [materials, carpet, doors] = flatLines;
  const lines = [carpet!, { ...materials!, categoryId: 'retired' }, doors!];
  const flat = { ...started, lines };
  const before = structuredClone(flat);
  const read = readEstimateDraft(flat);
  assert.deepEqual(read.categories, [
    { categoryId: 'flooring', code: '0900', name: 'Flooring' },
    { categoryId: 'retired', code: '', name: 'retired' },
  ]);
  assert.deepEqual(read.items, lines.map(({ lineId, categoryId, name }) => ({ itemId: lineId, categoryId, name, code: '' })));
  assert.deepEqual(read.lines, lines.map(({ quantity, ...line }) => ({ ...line, itemId: line.lineId, taxable: true, quantityThousandths: quantity === null ? null : quantity * 1000 })));
  assert.equal(read.defaultMarkupBps, 1000);
  assert.deepEqual(read.lines.map((line) => line.markupBps), lines.map((line) => line.markupBps));
  const oldCharges = lines.map((line) => {
    const cost = line.link === 'overridden' ? line.manualCostCents : line.quantity === null ? null : line.quantity * line.unitCostCents;
    return cost === null ? null : chargeBeforeTaxCents(cost, line.markupBps);
  });
  assert.deepEqual(read.lines.map((line) => projectLine(line, read.defaultMarkupBps).chargeBeforeTaxCents), oldCharges);
  assert.deepEqual(estimateTotalLabel(estimateRows(template, read)), {
    cents: 25306, amounts: { costCents: 23005, afterMarkupCents: 25306, taxCents: 0, totalCents: 25306 },
    incompleteCount: 1, label: 'Partial estimate total (1 incomplete line)',
  });
  assert.deepEqual(flat, before);
  assert.equal(readEstimateDraft(read), read);
  const unknown = readEstimateDraft({ ...flat, templateId: 'retired-template' });
  assert.equal(unknown.defaultMarkupBps, 0);
  assert.deepEqual(unknown.lines.map((line) => projectLine(line, unknown.defaultMarkupBps).chargeBeforeTaxCents), oldCharges);
});

test('decimal quantities round cost once half up before applying markup', () => {
  const { template } = loadTemplate();
  const initial = deriveDraft(template, 'SYN-ROUNDING');
  for (const [quantityThousandths, unitCostCents, cents] of [
    [12500, 800, 10000], [333, 1000, 333], [335, 1000, 335],
    [1001, 50, 50], [2500, 1, 3], [10000, 2000, 20000],
  ] as const) {
    const updated = putLine(initial, { lineId: 'materials', unitCostCents, quantityThousandths });
    const item = projectLine(updated.lines[0]!, updated.defaultMarkupBps);
    assert.equal(item.proposedCostCents, cents);
    assert.equal(item.chargeBeforeTaxCents, chargeBeforeTaxCents(cents, 1000));
  }
});

test('explicit zero stays distinct from an unknown quantity in the table rows', () => {
  const { template } = loadTemplate();
  const draft = deriveDraft(template, 'SYN-EST-1');
  const rows = estimateRows(template, draft);
  const carpet = lineById(rows, 'carpet');
  const doors = lineById(rows, 'exterior-doors');
  if (!carpet || !doors) throw new Error('missing_rows');
  assert.equal(carpet.projection.link, 'calculated');
  assert.equal(carpet.projection.proposedCostCents, 0);
  assert.equal(carpet.projection.usedCostCents, 0);
  assert.equal(doors.projection.quantityStatus, 'missing');
  assert.equal(doors.projection.usedCostCents, null);
  assert.equal(parseManualCostCents('0'), 0);
  assert.equal(parseManualCostCents('230'), 23000);
  assert.equal(parseManualCostCents(''), null);
});

test('an out-of-range quantity is refused and a stored one does not close the estimate', () => {
  const { template } = loadTemplate();
  const draft = deriveDraft(template, 'SYN-EST-1');
  const before = draft.lines.find((line) => line.lineId === 'materials')?.quantityThousandths;
  assert.throws(() => setQuantity(draft, 'materials', 1_000_000_000_000), (error: unknown) => {
    return error instanceof EstimateInputError && error.code === 'amount_out_of_range';
  });
  assert.equal(draft.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, before);
  const stored = structuredClone(draft);
  const materials = stored.lines.find((line) => line.lineId === 'materials');
  if (!materials) throw new Error('missing_materials');
  materials.quantityThousandths = 1_000_000_000_000_000;
  assert.equal(projectLine(materials, template.defaultMarkupBps).chargeStatus, 'out_of_range');
  assert.doesNotThrow(() => estimateRows(template, stored));
});

test('the estimate total says when an included line is incomplete', () => {
  const { template } = loadTemplate();
  const draft = deriveDraft(template, 'SYN-EST-1');
  const partial = estimateTotalLabel(estimateRows(template, draft));
  assert.equal(partial.incompleteCount, 1);
  assert.equal(partial.cents, 22000);
  assert.equal(partial.label, 'Partial estimate total (1 incomplete line)');
  const filled = setQuantity(draft, 'exterior-doors', 1);
  const complete = estimateTotalLabel(estimateRows(template, filled));
  assert.equal(complete.incompleteCount, 0);
  assert.equal(complete.cents, 22000 + 49500);
  assert.equal(complete.label, 'Estimate total');
  const doors = lineById(estimateRows(template, filled), 'exterior-doors');
  assert.match(doors ? calculationText(doors) : '', /1 × \$450\.00 = \$450\.00\. Cost used \$450\.00, plus 10% markup = \$495\.00 charge\./);
  assert.doesNotMatch(doors ? calculationText(doors) : '', /Rounded/);
});

test('reconnect refuses a calculated cost outside the stored range and changes nothing', () => {
  const { template } = loadTemplate();
  let draft = setManualCost(deriveDraft(template, 'SYN-EST-RANGE'), 'exterior-doors', 100);
  draft = setQuantity(draft, 'exterior-doors', 20_000_000);
  assert.throws(() => reconnect(draft, 'exterior-doors'), (error: unknown) => error instanceof EstimateInputError && error.code === 'amount_out_of_range');
  assert.equal(draft.lines.find((line) => line.lineId === 'exterior-doors')?.link, 'overridden');
  assert.equal(reconnect(setQuantity(draft, 'exterior-doors', 2), 'exterior-doors').lines.find((line) => line.lineId === 'exterior-doors')?.link, 'calculated');
});
