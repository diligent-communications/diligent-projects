import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveDraft, estimateRows, estimateTax, estimateTaxFromRows, putLine, setEstimateTaxRate, setEstimateTaxable } from './model.ts';
import { starterTemplate } from './templates.ts';

const taxable = (chargeCents: number | null) => ({ taxable: true, chargeCents });

test('estimate tax rounds half up once on the sum of taxable charges, in whole cents', () => {
  assert.deepEqual(estimateTax(840, [taxable(552_152)]), { taxableCents: 552_152, taxCents: 46_381, totalWithTaxCents: 598_533, partial: false });
  assert.deepEqual(estimateTax(825, [taxable(1010), taxable(1010)]), { taxableCents: 2020, taxCents: 167, totalWithTaxCents: 2187, partial: false });
  assert.deepEqual(estimateTax(200, [taxable(25)]), { taxableCents: 25, taxCents: 1, totalWithTaxCents: 26, partial: false });
  assert.deepEqual(estimateTax(10_000, [{ taxable: false, chargeCents: 25 }]), { taxableCents: 0, taxCents: 0, totalWithTaxCents: 25, partial: false });
  assert.deepEqual(estimateTax(0, [taxable(25)]), { taxableCents: 25, taxCents: 0, totalWithTaxCents: 25, partial: false });
  assert.deepEqual(estimateTax(null, [taxable(25)]), { taxableCents: 25, taxCents: null, totalWithTaxCents: null, partial: false });
  assert.deepEqual(estimateTax(200, [taxable(25), taxable(null)]), { taxableCents: 25, taxCents: 1, totalWithTaxCents: 26, partial: true });
  assert.deepEqual(estimateTax(200, [taxable(null)]), { taxableCents: 0, taxCents: 0, totalWithTaxCents: null, partial: true });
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
  assert.deepEqual(changed.map((row) => row.kind === 'line' ? row.projection : row), rows.map((row) => row.kind === 'line' ? row.projection : row));
  assert.deepEqual(estimateTaxFromRows(840, rows), { taxableCents: 22_000, taxCents: 1848, totalWithTaxCents: 23_848, partial: true });
  assert.deepEqual(estimateTaxFromRows(840, changed), { taxableCents: 0, taxCents: 0, totalWithTaxCents: 22_000, partial: true });
});
