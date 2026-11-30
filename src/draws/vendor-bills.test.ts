import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDrawCommand, type DrawCommand } from './commands.ts';
import { drawHelperRow, recordedCostCents } from './engine.ts';
import { syntheticDrawBook } from './fixtures.ts';
import { DrawsError, type DrawBook } from './model.ts';
import { billKey, lookupBills, registerBill, suggestMatches, unresolvedBills } from './vendor-bills.ts';

function run(book: DrawBook, ...commands: DrawCommand[]): DrawBook {
  return commands.reduce(
    (current, command) =>
      applyDrawCommand(current, command, {
        actor: { kind: 'person', label: 'Synthetic person' },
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

/* ---------------------------------------------------------------- review fixes */

test('registerBill type-checks every field and refuses with a code, never a crash', () => {
  const book = syntheticDrawBook();
  const base = { billId: 'b-x', vendorLabel: 'Sample Vendor', billNumber: 'X-1', description: 'Something', amountCents: 1_000 };
  const register = (bill: Record<string, unknown>) => registerBill(book, bill as never, 'manual_upload');
  rejects(() => register({ ...base, description: 42 }), 'bill_field_invalid');
  rejects(() => register({ ...base, costCode: 3100 }), 'bill_field_invalid');
  rejects(() => register({ ...base, costCode: ['03-100'] }), 'bill_field_invalid');
  rejects(() => register({ ...base, vendorLabel: ['Sample Vendor'] }), 'bill_field_invalid');
  rejects(() => register({ ...base, billNumber: 1001 }), 'bill_field_invalid');
  rejects(() => register({ ...base, vendorLabel: '  ' }), 'bill_field_required');
  rejects(() => register({ ...base, amountCents: undefined }), 'bill_field_required');
  rejects(() => register({ ...base, amountCents: '10' }), 'money_not_whole_cents');
  // A one-element array that would print as a valid digest is refused, not stored.
  rejects(() => register({ ...base, documentSha256: ['a'.repeat(64)] }), 'document_digest_invalid');
  rejects(() => register({ ...base, documentSha256: 'A'.repeat(64) }), 'document_digest_invalid');
  rejects(() => registerBill(book, null as never, 'manual_upload'), 'bill_field_invalid');
  rejects(() => registerBill(book, base as never, 'email' as never), 'bill_field_invalid');
  // Optional fields may be missing or null.
  const fine = register({ ...base, description: undefined, costCode: null, documentSha256: null });
  assert.equal(fine.bills[0]?.description, '');
  assert.equal(fine.bills[0]?.costCode, null);
  assert.equal(fine.bills[0]?.document, null);
});

test('duplicate bills are caught across case, spaces and punctuation in vendor and bill number', () => {
  assert.equal(billKey('SL-1001'), billKey('sl 1001'));
  assert.equal(billKey('SL-1001'), billKey('SL1001'));
  assert.notEqual(billKey('SL-1001'), billKey('SL-1002'));
  const book = run(syntheticDrawBook(), { type: 'register_bill', source: 'manual_upload', bill: lumberBill });
  for (const variant of [
    { billNumber: 'SL1001' },
    { billNumber: 'sl 1001' },
    { billNumber: 'SL.1001', vendorLabel: 'Sample Lumber Supply, ' },
    { vendorLabel: 'sample-lumber supply' },
  ]) {
    rejects(() => run(book, { type: 'register_bill', source: 'manual_upload', bill: { ...lumberBill, billId: 'other', ...variant } }), 'duplicate_bill');
  }
  // A different vendor with the same number is a different bill.
  const other = run(book, { type: 'register_bill', source: 'manual_upload', bill: { ...lumberBill, billId: 'other', vendorLabel: 'Sample Concrete' } });
  assert.equal(other.bills.length, 2);
});

test('an uploaded file record must match its fingerprint and size limits', () => {
  const book = syntheticDrawBook();
  const sha = 'c'.repeat(64);
  const document = { fileName: 'bill.pdf', mediaType: 'application/pdf', byteLength: 2048, sha256: sha };
  const bill = { billId: 'f1', vendorLabel: 'Sample Vendor', billNumber: 'F-1', description: 'With file', amountCents: 500, documentSha256: sha, document };
  const kept = registerBill(book, bill, 'manual_upload');
  assert.deepEqual(kept.bills[0]?.document, document);
  rejects(() => registerBill(book, { ...bill, document: { ...document, sha256: 'd'.repeat(64) } }, 'manual_upload'), 'document_digest_mismatch');
  rejects(() => registerBill(book, { ...bill, document: { ...document, byteLength: 0 } }, 'manual_upload'), 'document_empty');
  rejects(() => registerBill(book, { ...bill, document: { ...document, byteLength: 8 * 1024 * 1024 + 1 } }, 'manual_upload'), 'document_too_large');
  rejects(() => registerBill(book, { ...bill, document: { ...document, fileName: 7 } as never }, 'manual_upload'), 'document_invalid');
  // The same file under another bill number is the same document.
  rejects(() => registerBill(kept, { ...bill, billId: 'f2', billNumber: 'F-2' }, 'manual_upload'), 'duplicate_bill');
});
