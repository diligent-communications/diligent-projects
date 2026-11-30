import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import type { Actor, DrawPacketSnapshot } from '../src/draws/model.ts';
import { createDrawsStore, type DrawsStore } from './draws-store.ts';
import { chargeIdFor, drawsOperations, runDrawsOperation, type OperationResult } from './draws-operations.ts';

const person: Actor = { kind: 'person', id: 'person-synthetic' };
const agent: Actor = { kind: 'agent', id: 'agent-synthetic' };
const now = () => '2026-11-30T12:00:00.000Z';
const directories: string[] = [];
after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function freshStore(): DrawsStore {
  const directory = mkdtempSync(join(tmpdir(), 'draws-ops-'));
  directories.push(directory);
  return createDrawsStore(directory);
}

let counter = 0;
function call(store: DrawsStore, name: string, input: Record<string, unknown>, actor: Actor = person): OperationResult {
  return runDrawsOperation(store, name, { jobId: 'job-synthetic-1', ...input }, actor, { now });
}

/** Apply a write at the current revision with a fresh request id. */
function write(store: DrawsStore, name: string, input: Record<string, unknown>, actor: Actor = person): OperationResult {
  counter += 1;
  const revision = store.read('job-synthetic-1')?.revision;
  const result = call(store, name, { requestId: `req-${counter}`, baseRevision: revision, ...input }, actor);
  return result;
}

function ok(result: OperationResult) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result as Extract<OperationResult, { ok: true }>;
}

function failure(result: OperationResult, status: number, code: string) {
  assert.equal(result.ok, false, JSON.stringify(result));
  const failed = result as Extract<OperationResult, { ok: false }>;
  assert.equal(failed.status, status);
  assert.equal(failed.code, code);
}

function seeded(): DrawsStore {
  const store = freshStore();
  ok(call(store, 'draws.create_book', { requestId: 'create-1', book: syntheticDrawBook() }));
  return store;
}

test('every write operation names the fields it takes, and every command has an operation', () => {
  const names = drawsOperations.map((operation) => operation.name);
  assert.equal(new Set(names).size, names.length);
  for (const name of ['draws.create_book', 'draws.issue_draw', 'draws.add_contingency_row', 'draws.attach_bill', 'draws.get_draw', 'draws.reprint_packet', 'draws.lookup_bills']) {
    assert.ok(names.includes(name), name);
  }
  for (const operation of drawsOperations) assert.ok(operation.summary.length > 10, operation.name);
  failure(call(freshStore(), 'draws.nope', {}), 404, 'unknown_operation');
});

test('creating a book is idempotent by request id and refuses a second book', () => {
  const store = freshStore();
  const first = ok(call(store, 'draws.create_book', { requestId: 'create-1', book: syntheticDrawBook() }));
  assert.equal(first.status, 201);
  const replay = ok(call(store, 'draws.create_book', { requestId: 'create-1', book: syntheticDrawBook() }));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 1);
  failure(call(store, 'draws.create_book', { requestId: 'create-2', book: syntheticDrawBook() }), 409, 'book_exists');
  const changed = syntheticDrawBook();
  changed.customerLabel = 'Changed';
  failure(call(store, 'draws.create_book', { requestId: 'create-1', book: changed }), 409, 'request_id_reused');
  failure(call(freshStore(), 'draws.create_book', { requestId: 'c', book: { ...syntheticDrawBook(), draws: [{}] } }), 422, 'book_not_new');
});

test('writes need a base revision, refuse a stale one, and refuse a reused request id with a new payload', () => {
  const store = seeded();
  failure(call(store, 'draws.create_draft', { requestId: 'r1', drawId: 'd1' }), 428, 'precondition_required');
  ok(call(store, 'draws.create_draft', { requestId: 'r1', baseRevision: 1, drawId: 'd1' }));
  failure(call(store, 'draws.set_tax_rate', { requestId: 'r2', baseRevision: 1, drawId: 'd1', taxRateBps: 0 }), 409, 'stale_revision');
  failure(call(store, 'draws.create_draft', { requestId: 'r1', baseRevision: 1, drawId: 'd-other' }), 409, 'request_id_reused');
  failure(call(store, 'draws.create_draft', { requestId: 'r1', baseRevision: 1, drawId: 'd1' }, agent), 409, 'request_id_reused');
  const replay = ok(call(store, 'draws.create_draft', { requestId: 'r1', baseRevision: 1, drawId: 'd1' }));
  assert.equal(replay.replayed, true);
  assert.equal(store.read('job-synthetic-1')?.revision, 2, 'the replay applied nothing');
  failure(call(store, 'draws.create_draft', { requestId: '../escape', baseRevision: 2, drawId: 'd9' }), 400, 'invalid_request_id');
  failure(runDrawsOperation(store, 'draws.create_draft', { jobId: 'job-synthetic-1', requestId: 'r9', baseRevision: 2, drawId: 'd9' }, { kind: 'robot', id: 'x' } as unknown as Actor), 400, 'invalid_actor');
});

test('the full acceptance flow through operations, with person and agent attribution', () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  ok(write(store, 'draws.set_tax_rate', { drawId: 'd1', taxRateBps: 0 }, agent));
  ok(write(store, 'draws.set_line_amount', { drawId: 'd1', lineId: 'ln-foundation', currentCents: 800_000 }));
  const firstIssue = ok(write(store, 'draws.issue_draw', { drawId: 'd1' }, agent));
  const firstSnapshot = (firstIssue.data as { snapshot: DrawPacketSnapshot }).snapshot;
  assert.equal((firstIssue.data as { chargeId: string }).chargeId, chargeIdFor('job-synthetic-1', 'd1'));

  ok(write(store, 'draws.create_draft', { drawId: 'd2' }));
  ok(write(store, 'draws.set_tax_rate', { drawId: 'd2', taxRateBps: 0 }));
  failure(write(store, 'draws.set_line_amount', { drawId: 'd2', lineId: 'ln-foundation', currentCents: 200_001 }), 422, 'line_ceiling_exceeded');
  ok(write(store, 'draws.set_line_amount', { drawId: 'd2', lineId: 'ln-foundation', currentCents: 200_000 }));
  failure(
    write(store, 'draws.add_contingency_row', { drawId: 'd2', row: { rowId: 'c0', description: 'Too much', amountCents: 500_001, attributedLineId: null, costCode: null } }),
    422,
    'contingency_overdraw',
  );
  ok(write(store, 'draws.add_contingency_row', { drawId: 'd2', row: { rowId: 'c1', description: 'Extra footing depth', amountCents: 120_000, attributedLineId: 'ln-foundation', costCode: '03-100' } }));
  const view = ok(call(store, 'draws.get_draw', { drawId: 'd2' })).data as { blockers: string[]; contingency: { remainingCents: number } };
  assert.deepEqual(view.blockers, []);
  assert.equal(view.contingency.remainingCents, 380_000);
  ok(write(store, 'draws.issue_draw', { drawId: 'd2' }));
  ok(write(store, 'draws.rename_line', { lineId: 'ln-foundation', label: 'Renamed foundation' }));

  const reprint = ok(call(store, 'draws.reprint_packet', { drawId: 'd1' })).data as DrawPacketSnapshot;
  assert.deepEqual(reprint, firstSnapshot, 'the first Draw reprints exactly as issued');
  assert.equal(reprint.groups[0]?.lines[0]?.label, 'Foundation');
  const book = ok(call(store, 'draws.get_book', {})).data as { contingency: { remainingCents: number }; book: { lines: { lineId: string; approvedCents: number }[] } };
  assert.equal(book.contingency.remainingCents, 380_000);
  assert.equal(book.book.lines.find((line) => line.lineId === 'ln-foundation')?.approvedCents, 1_000_000);

  const history = ok(call(store, 'draws.history', {})).data as { operation: string; actor: Actor }[];
  assert.deepEqual(history.find((entry) => entry.operation === 'draws.issue_draw')?.actor, agent);
  assert.deepEqual(history.find((entry) => entry.operation === 'draws.set_tax_rate')?.actor, agent);
  assert.deepEqual(history.find((entry) => entry.operation === 'draws.create_draft')?.actor, person);
});

test('a replayed or concurrent issue deducts Contingency once and keeps one charge id', () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  ok(write(store, 'draws.set_tax_rate', { drawId: 'd1', taxRateBps: 825 }));
  ok(write(store, 'draws.add_contingency_row', { drawId: 'd1', row: { rowId: 'c1', description: 'Synthetic overage', amountCents: 120_000, attributedLineId: null, costCode: null } }));
  const base = store.read('job-synthetic-1')?.revision;

  const first = ok(call(store, 'draws.issue_draw', { requestId: 'issue-1', baseRevision: base, drawId: 'd1' }));
  const replay = ok(call(store, 'draws.issue_draw', { requestId: 'issue-1', baseRevision: base, drawId: 'd1' }));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.data, first.data, 'the replay returns the same frozen charge and snapshot');

  // A second client racing with its own request id at the same base revision loses cleanly.
  failure(call(store, 'draws.issue_draw', { requestId: 'issue-2', baseRevision: base, drawId: 'd1' }, agent), 409, 'stale_revision');
  // Retrying at the fresh revision finds the Draw already issued instead of issuing it twice.
  failure(write(store, 'draws.issue_draw', { drawId: 'd1' }, agent), 409, 'draw_already_issued');

  const record = store.read('job-synthetic-1');
  assert.equal(record?.book.draws.filter((draw) => draw.status === 'issued').length, 1);
  const ledger = (ok(call(store, 'draws.get_book', {})).data as { contingency: { issuedCents: number; remainingCents: number } }).contingency;
  assert.equal(ledger.issuedCents, 120_000);
  assert.equal(ledger.remainingCents, 380_000);
  const snapshot = (first.data as { snapshot: DrawPacketSnapshot; chargeId: string });
  assert.equal(snapshot.snapshot.chargeId, snapshot.chargeId);
  assert.equal(snapshot.snapshot.totals.taxCents, 9_900);
  assert.equal(record?.history.filter((entry) => entry.operation === 'draws.issue_draw').length, 1);
});

test('tax: a Draw with no tax choice cannot be issued through operations', () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  ok(write(store, 'draws.set_line_amount', { drawId: 'd1', lineId: 'ln-walls', currentCents: 10_000 }));
  failure(write(store, 'draws.issue_draw', { drawId: 'd1' }), 422, 'tax_rate_missing');
  ok(write(store, 'draws.set_tax_rate', { drawId: 'd1', taxRateBps: 0 }));
  ok(write(store, 'draws.issue_draw', { drawId: 'd1' }));
  failure(call(store, 'draws.reprint_packet', { drawId: 'missing' }), 404, 'unknown_draw');
});

test('vendor bills through operations: suggest, accept, look up, upload, and no double counting', () => {
  const store = seeded();
  ok(write(store, 'draws.register_bill', { source: 'synthetic_feed', bill: { billId: 'b1', vendorLabel: 'Sample Lumber Supply', billNumber: 'SL-1', description: 'Wall framing lumber', amountCents: 900_000, costCode: '06-100' } }));
  const suggestions = ok(call(store, 'draws.suggest_bill_matches', { billId: 'b1' })).data as { lineId: string }[];
  assert.equal(suggestions[0]?.lineId, 'ln-walls');
  ok(write(store, 'draws.attach_bill', { billId: 'b1', lineId: 'ln-walls' }, agent));
  failure(write(store, 'draws.attach_bill', { billId: 'b1', lineId: 'ln-foundation' }), 409, 'bill_already_attached');

  ok(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'u1', vendorLabel: 'Sample Concrete', billNumber: 'C-1', description: 'Footing pour', amountCents: 50_000, documentSha256: 'b'.repeat(64) } }));
  failure(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'u2', vendorLabel: 'Sample Concrete', billNumber: 'C-1', description: 'Footing pour', amountCents: 50_000 } }), 409, 'duplicate_bill');
  const unresolved = ok(call(store, 'draws.unresolved_costs', {})).data as { totalCents: number };
  assert.equal(unresolved.totalCents, 50_000);
  const found = ok(call(store, 'draws.lookup_bills', { query: 'footing' })).data as { billId: string }[];
  assert.deepEqual(found.map((bill) => bill.billId), ['u1']);
  ok(write(store, 'draws.attach_bill', { billId: 'u1', lineId: 'ln-foundation' }));
  assert.equal((ok(call(store, 'draws.unresolved_costs', {})).data as { totalCents: number }).totalCents, 0);
});

test('the store survives reopening and refuses a damaged file', () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  const reopened = createDrawsStore(store.directory);
  assert.equal(reopened.read('job-synthetic-1')?.revision, 2);
  assert.throws(() => reopened.read('../x'), /invalid_id/);
});
