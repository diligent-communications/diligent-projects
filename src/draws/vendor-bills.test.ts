import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDrawCommand, type DrawCommand } from './commands.ts';
import { drawHelperRow, recordedCostCents } from './engine.ts';
import { syntheticDrawBook } from './fixtures.ts';
import { DrawsError, type DrawBook } from './model.ts';
import { lookupBills, suggestMatches, unresolvedBills } from './vendor-bills.ts';

function run(book: DrawBook, ...commands: DrawCommand[]): DrawBook {
  return commands.reduce(
    (current, command) =>
      applyDrawCommand(current, command, {
        actor: { kind: 'person', id: 'person-synthetic' },
        requestId: 'req',
        now: '2026-11-30T12:00:00.000Z',
        chargeId: 'chg',
      }),
    book,
  );
}

function rejects(fn: () => unknown, code: string) {
  assert.throws(fn, (error: unknown) => error instanceof DrawsError && error.code === code);
}

const lumberBill = {
  billId: 'bill-1',
  vendorLabel: 'Sample Lumber Supply',
  billNumber: 'SL-1001',
  description: 'Wall framing studs and plates',
  amountCents: 900_000,
  costCode: '06-100',
};

test('a feed bill is suggested against the matching line, accepted, and counted once', () => {
  let book = run(syntheticDrawBook(), { type: 'register_bill', bill: lumberBill, source: 'synthetic_feed' });
  assert.equal(unresolvedBills(book).totalCents, 900_000, 'an unmatched bill stays visible as unresolved cost');
  const suggestions = suggestMatches(book, 'bill-1');
  assert.equal(suggestions[0]?.lineId, 'ln-walls');
  assert.ok(suggestions[0]?.reasons.some((reason) => reason.includes('06-100')));

  book = run(book, { type: 'create_draft', drawId: 'd1' }, { type: 'attach_bill', billId: 'bill-1', lineId: 'ln-walls' });
  assert.equal(recordedCostCents(book, 'ln-walls'), 900_000);
  assert.equal(drawHelperRow(book, 'd1', 'ln-walls').targetBeforeTaxCents, 1_080_000);
  assert.equal(unresolvedBills(book).bills.length, 0);
  rejects(() => run(book, { type: 'attach_bill', billId: 'bill-1', lineId: 'ln-walls' }), 'bill_already_attached');
  rejects(() => run(book, { type: 'attach_bill', billId: 'bill-1', lineId: 'ln-foundation' }), 'bill_already_attached');
});

test('rejecting and reassigning a match moves the cost without counting it twice', () => {
  let book = run(
    syntheticDrawBook(),
    { type: 'register_bill', bill: lumberBill, source: 'synthetic_feed' },
    { type: 'attach_bill', billId: 'bill-1', lineId: 'ln-walls' },
    { type: 'reassign_bill', billId: 'bill-1', lineId: 'ln-foundation' },
  );
  assert.equal(recordedCostCents(book, 'ln-walls'), null);
  assert.equal(recordedCostCents(book, 'ln-foundation'), 900_000);

  book = run(book, { type: 'reject_bill_match', billId: 'bill-1', lineId: 'ln-foundation' });
  assert.equal(recordedCostCents(book, 'ln-foundation'), null);
  assert.equal(unresolvedBills(book).totalCents, 900_000);
  assert.ok(!suggestMatches(book, 'bill-1').some((item) => item.lineId === 'ln-foundation'), 'a rejected line is not suggested again');
});

test('manual lookup finds an indexed bill, and attaching it adds to hand-entered cost', () => {
  let book = run(
    syntheticDrawBook(),
    { type: 'register_bill', bill: lumberBill, source: 'synthetic_feed' },
    {
      type: 'register_bill',
      bill: { billId: 'bill-2', vendorLabel: 'Sample Paint Co', billNumber: 'PC-77', description: 'Interior paint', amountCents: 120_000, costCode: '09-900' },
      source: 'synthetic_feed',
    },
    { type: 'set_manual_cost', lineId: 'ln-paint-a', manualCostCents: 30_000 },
  );
  assert.deepEqual(lookupBills(book, 'pc-77').map((bill) => bill.billId), ['bill-2']);
  assert.deepEqual(lookupBills(book, 'sample').map((bill) => bill.billId), ['bill-1', 'bill-2']);
  book = run(book, { type: 'attach_bill', billId: 'bill-2', lineId: 'ln-paint-a' });
  assert.equal(recordedCostCents(book, 'ln-paint-a'), 150_000);
  assert.equal(recordedCostCents(book, 'ln-paint-b'), null, 'the same-label line keeps its own cost');
});

test('a manual upload is indexed for later lookup, and a duplicate upload is refused', () => {
  const sha = 'a'.repeat(64);
  let book = run(syntheticDrawBook(), {
    type: 'register_bill',
    bill: { billId: 'up-1', vendorLabel: 'Sample Concrete', billNumber: 'C-12', description: 'Footing pour', amountCents: 400_000, documentSha256: sha },
    source: 'manual_upload',
  });
  const found = lookupBills(book, 'footing');
  assert.equal(found[0]?.source, 'manual_upload');
  assert.equal(found[0]?.documentSha256, sha);

  // Same document bytes under a new id, or the same vendor bill number, is the same cost.
  rejects(
    () => run(book, { type: 'register_bill', bill: { billId: 'up-2', vendorLabel: 'Other', billNumber: 'X', description: '', amountCents: 400_000, documentSha256: sha }, source: 'manual_upload' }),
    'duplicate_bill',
  );
  rejects(
    () => run(book, { type: 'register_bill', bill: { billId: 'up-3', vendorLabel: ' sample concrete ', billNumber: 'c-12', description: '', amountCents: 1 }, source: 'manual_upload' }),
    'duplicate_bill',
  );
  assert.throws(
    () => run(book, { type: 'register_bill', bill: { billId: 'up-3', vendorLabel: 'Sample Concrete', billNumber: 'C-12', description: '', amountCents: 1 }, source: 'manual_upload' }),
    (error: unknown) => error instanceof DrawsError && error.details.existingBillId === 'up-1',
    'the refusal points at the existing copy to attach instead',
  );
  book = run(book, { type: 'attach_bill', billId: 'up-1', lineId: 'ln-foundation' });
  assert.equal(recordedCostCents(book, 'ln-foundation'), 400_000);
  rejects(() => run(book, { type: 'register_bill', bill: { billId: 'bad', vendorLabel: 'V', billNumber: 'N', description: '', amountCents: 1.5 }, source: 'manual_upload' }), 'money_not_whole_cents');
});
