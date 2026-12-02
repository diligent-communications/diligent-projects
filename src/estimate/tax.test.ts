import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveDraft, estimateRows, estimateTotalLabel, projectLine, putLine, roundEstimateTaxCents, setEstimateTaxRate, setEstimateTaxable } from './model.ts';
import { starterTemplate } from './templates.ts';

test('estimate tax rounds halves away from zero on each line in whole cents', () => {
  const draft = deriveDraft(starterTemplate, 'SYN-ROUND-TAX');
  const base = { ...draft.lines[0]!, quantityThousandths: 1000, markupBps: 0 };
  const first = { ...base, unitCostCents: 1010 };
  const second = { ...first, lineId: 'second' };
  const sum = (rate: number | null, lines: typeof draft.lines) =>
    estimateTotalLabel(estimateRows(starterTemplate, { ...draft, taxRateBps: rate, lines }));
  const mixed = sum(825, [first, second]);
  assert.equal(projectLine(first, 0, 825).taxCents, 83);
  assert.equal(projectLine(second, 0, 825).taxCents, 83);
  assert.deepEqual(mixed.amounts, { costCents: 2020, afterMarkupCents: 2020, taxCents: 166, totalCents: 2186 });
  assert.equal(roundEstimateTaxCents(552_152, 840), 46_381);
  assert.equal(roundEstimateTaxCents(25, 200), 1);
  assert.equal(roundEstimateTaxCents(-25, 200), -1);
  assert.equal(roundEstimateTaxCents(-24, 200), 0);
  assert.equal(projectLine({ ...first, taxable: false }, 0, 10_000).taxCents, 0);
  assert.equal(projectLine(first, 0, 0).totalCents, 1010);
  assert.equal(projectLine(first, 0, null).totalCents, 1010);
  const missing = { ...second, quantityThousandths: null };
  const partial = sum(825, [first, missing]);
  assert.equal(partial.incompleteCount, 1);
  assert.deepEqual(partial.amounts, { costCents: 1010, afterMarkupCents: 1010, taxCents: 83, totalCents: 1093 });
  const absent = sum(825, [missing]);
  assert.equal(absent.incompleteCount, 1);
  assert.deepEqual(absent.amounts, { costCents: null, afterMarkupCents: null, taxCents: null, totalCents: null });
});

test('taxable defaults to true and preserves an explicit false while all line charges stay before tax', () => {
  const draft = deriveDraft(starterTemplate, 'SYN-TAX-1');
  assert.ok(draft.lines.every(({ taxable }) => taxable));
  const taxableByDefault = putLine(draft, { lineId: 'sample', itemId: 'framing', name: 'Sample' });
  assert.equal(taxableByDefault.lines.at(-1)?.taxable, true);
  const unticked = putLine(draft, { lineId: 'sample', itemId: 'framing', name: 'Sample', taxable: false });
  assert.equal(putLine(unticked, { lineId: 'sample', name: 'Updated' }).lines.at(-1)?.taxable, false);

  const priced = setEstimateTaxRate(draft, 840);
  const rows = estimateRows(starterTemplate, priced);
  const changed = estimateRows(starterTemplate, setEstimateTaxable(priced, ['materials'], false));
  const priceFacts = (estimate: typeof rows) => estimate.map((row) => row.kind === 'line'
    ? [row.projection.chargeStatus, row.projection.usedCostCents, row.projection.chargeBeforeTaxCents] : row);
  assert.deepEqual(priceFacts(changed), priceFacts(rows));
  assert.deepEqual(estimateTotalLabel(rows).amounts, { costCents: 20_000, afterMarkupCents: 22_000, taxCents: 1848, totalCents: 23_848 });
  assert.deepEqual(estimateTotalLabel(changed).amounts, { costCents: 20_000, afterMarkupCents: 22_000, taxCents: 0, totalCents: 22_000 });
});
