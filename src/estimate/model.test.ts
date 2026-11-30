import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  chargeBeforeTaxCents,
  deriveDraft,
  estimateRows,
  EstimateInputError,
  freezeTemplate,
  lineById,
  parseManualCostCents,
  projectLine,
  reconnect,
  setManualCost,
  setQuantity,
  type EstimateTemplate,
} from './model.ts';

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
    template.categories[0]!.lines[0]!.quantity = 99;
  }, TypeError);

  let draft = deriveDraft(template, 'SYN-EST-1');
  let view = projectLine(draft.lines[0]!);
  assert.equal(view.quantity, 10);
  assert.equal(view.proposedCostCents, 20000);
  assert.equal(view.usedCostCents, 20000);
  assert.equal(view.chargeBeforeTaxCents, 22000);
  assert.equal(view.link, 'calculated');
  assert.equal(view.manualCostCents, null);
  assert.equal(view.taxApplied, false);

  draft = setManualCost(draft, 'materials', 23000);
  draft = setQuantity(draft, 'materials', 12);
  view = projectLine(draft.lines[0]!);
  assert.equal(view.proposedCostCents, 24000);
  assert.equal(view.usedCostCents, 23000);
  assert.equal(view.chargeBeforeTaxCents, 25300);
  assert.equal(view.link, 'overridden');
  assert.equal(view.manualCostCents, 23000);

  draft = reconnect(draft, 'materials');
  view = projectLine(draft.lines[0]!);
  assert.equal(view.link, 'calculated');
  assert.equal(view.manualCostCents, 23000);
  assert.equal(view.usedCostCents, 24000);
  assert.equal(view.chargeBeforeTaxCents, 26400);

  const second = deriveDraft(template, 'SYN-EST-2');
  assert.equal(second.lines[0]!.quantity, 10);
  assert.equal(second.lines[0]!.manualCostCents, null);
  assert.equal(projectLine(second.lines[0]!).usedCostCents, 20000);
  assert.notEqual(second, draft);

  const hashAfter = createHash('sha256').update(readFileSync(templateUrl)).digest('hex');
  assert.equal(hashAfter, hashBefore);
  assert.equal(template.categories[0]!.lines[0]!.quantity, 10);

  const zero = projectLine(setManualCost(deriveDraft(template, 'SYN-EST-1'), 'materials', 0).lines[0]!);
  assert.equal(zero.link, 'overridden');
  assert.equal(zero.manualCostCents, 0);
  assert.equal(zero.usedCostCents, 0);
  assert.equal(zero.proposedCostCents, 20000);
  assert.notEqual(zero.usedCostCents, null);

  const missing = projectLine(setQuantity(deriveDraft(template, 'SYN-EST-1'), 'materials', null).lines[0]!);
  assert.equal(missing.quantityStatus, 'missing');
  assert.equal(missing.usedCostCents, null);
  assert.equal(missing.chargeBeforeTaxCents, null);
  assert.equal(missing.chargeStatus, 'missing');

  assert.throws(() => chargeBeforeTaxCents(1, 1000), (error: unknown) => {
    return error instanceof EstimateInputError && error.code === 'rounding_undecided';
  });

  const uneven = projectLine({
    ...deriveDraft(template, 'SYN-EST-1').lines[0]!,
    quantity: 1,
    unitCostCents: 1,
    manualCostCents: null,
    link: 'calculated',
  });
  assert.equal(uneven.usedCostCents, 1);
  assert.equal(uneven.chargeBeforeTaxCents, null);
  assert.equal(uneven.chargeStatus, 'rounding_undecided');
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
  const before = draft.lines.find((line) => line.lineId === 'materials')?.quantity;
  assert.throws(() => setQuantity(draft, 'materials', 1_000_000_000_000), (error: unknown) => {
    return error instanceof EstimateInputError && error.code === 'amount_out_of_range';
  });
  assert.equal(draft.lines.find((line) => line.lineId === 'materials')?.quantity, before);
  const stored = structuredClone(draft);
  const materials = stored.lines.find((line) => line.lineId === 'materials');
  if (!materials) throw new Error('missing_materials');
  materials.quantity = 1_000_000_000_000;
  assert.equal(projectLine(materials).chargeStatus, 'out_of_range');
  assert.doesNotThrow(() => estimateRows(template, stored));
});
