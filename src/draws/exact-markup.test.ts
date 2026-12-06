// The Draw book keeps an exact accepted markup (`markupMicroPercent`) beside the accepted amount. Draw targets price it
// with the estimate's own exact formula, which is the basis-point rule for every whole rate. Synthetic data only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { chargeBeforeTaxCentsAtMicroPercent } from '../estimate/model.ts';
import { assertBookComputable, lineTargetBeforeTaxCents, parseNewBook, setMarkup, targetBeforeTaxCents } from './engine.ts';
import { syntheticDrawBook } from './fixtures.ts';
import { formatLineMarkup, type DrawBook } from './model.ts';

function newBook(change: Record<string, unknown>) {
  const book = syntheticDrawBook();
  return { ...book, draws: [], bills: [], lines: [{ ...book.lines[0]!, ...change }, ...book.lines.slice(1)] } as unknown as DrawBook;
}

test('the exact target equals the basis-point target for every whole rate, and keeps a finer rate', () => {
  let cases = 0;
  for (let cost = 0; cost <= 250_000; cost += 997) {
    for (const bps of [0, 1, 99, 1000, 1235, 2500, 9999, 100_000, 1_000_000]) {
      assert.equal(lineTargetBeforeTaxCents(cost, { markupBps: bps }), targetBeforeTaxCents(cost, bps));
      assert.equal(chargeBeforeTaxCentsAtMicroPercent(cost, bps * 10_000), targetBeforeTaxCents(cost, bps));
      cases += 1;
    }
  }
  assert.ok(cases > 2000);
  assert.equal(lineTargetBeforeTaxCents(100_000, { markupBps: null, markupMicroPercent: 12_345_678 }), 112_346);
  assert.equal(lineTargetBeforeTaxCents(1_000_000, { markupBps: null, markupMicroPercent: 987_654_321 }), 10_876_543);
  assert.equal(lineTargetBeforeTaxCents(9999, { markupBps: null, markupMicroPercent: 1 }), 9999);
  assert.equal(lineTargetBeforeTaxCents(null, { markupBps: null, markupMicroPercent: 1 }), null);
  assert.throws(() => lineTargetBeforeTaxCents(Number.MAX_SAFE_INTEGER, { markupBps: null, markupMicroPercent: 1 }), { code: 'amount_out_of_range' });
});

test('a new book keeps a valid exact rate on a Fixed-Price line and refuses one it cannot keep', () => {
  const kept = parseNewBook(newBook({ markupBps: null, markupMicroPercent: 12_345_678 }));
  assert.equal(kept.lines[0]!.markupMicroPercent, 12_345_678);
  assert.equal(kept.lines[0]!.markupBps, null);
  assert.equal(Object.hasOwn(kept.lines[1]!, 'markupMicroPercent'), false);
  for (const change of [
    { markupBps: 2000, markupMicroPercent: 12_345_678 },
    { markupBps: null, markupMicroPercent: 12_340_000 },
    { markupBps: null, markupMicroPercent: 12.5 },
    { markupBps: null, markupMicroPercent: -1 },
    { markupBps: null, markupMicroPercent: 10_000_000_001 },
    { markupBps: null, markupMicroPercent: '12345678' },
    { markupBps: null, markupMicroPercent: 12_345_678, pricing: 'cost_plus' },
  ]) {
    assert.throws(() => parseNewBook(newBook(change)), { code: 'book_field_invalid' }, JSON.stringify(change));
  }
});

test('a markup entered or cleared on Draws replaces the exact rate, and the saved book is left as it was', () => {
  const book = parseNewBook(newBook({ markupBps: null, markupMicroPercent: 12_345_678 }));
  assertBookComputable(book);
  assert.equal(formatLineMarkup(book.lines[0]!), '12.345678%');
  const whole = setMarkup(book, 'ln-foundation', 1500);
  assert.equal(whole.lines[0]!.markupBps, 1500);
  assert.equal(Object.hasOwn(whole.lines[0]!, 'markupMicroPercent'), false);
  assert.equal(formatLineMarkup(whole.lines[0]!), '15%');
  // The original is unchanged.
  assert.equal(book.lines[0]!.markupMicroPercent, 12_345_678);
  const cleared = setMarkup(book, 'ln-foundation', null);
  assert.equal(cleared.lines[0]!.markupBps, null);
  assert.equal(Object.hasOwn(cleared.lines[0]!, 'markupMicroPercent'), false);
  assert.equal(formatLineMarkup(cleared.lines[0]!), 'Not chosen');
});

test('a whole rate saved beside an exact one, as only an earlier build could, is the rate Draws uses', () => {
  const book = parseNewBook(newBook({ markupBps: null, markupMicroPercent: 12_345_678 }));
  const both = { ...book.lines[0]!, markupBps: 1500 };
  assert.equal(lineTargetBeforeTaxCents(100_000, both), 115_000);
  assert.equal(formatLineMarkup(both), '15%');
});
