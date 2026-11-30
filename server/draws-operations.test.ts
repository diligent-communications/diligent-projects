import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { operationRequestFor, resultFromOperationAnswer, runScreenCommand, type CommandHandler, type ScreenState } from '../src/draws/client.ts';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import type { Actor, DrawBook, DrawPacketSnapshot } from '../src/draws/model.ts';
import { createDrawsStore, type DrawsStore } from './draws-store.ts';
import {
  chargeIdFor,
  drawsCatalogView,
  drawsHttpStatus,
  drawsOperations,
  runDrawsOperation,
  validActor,
  type DrawsOperationAnswer,
} from './draws-operations.ts';

const person: Actor = { kind: 'person', label: 'Sample Owner' };
const agent: Actor = { kind: 'agent', label: 'Synthetic agent' };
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
function call(store: DrawsStore, name: string, input: Record<string, unknown>, actor: Actor = person): DrawsOperationAnswer {
  return runDrawsOperation(store, name, { jobId: 'job-synthetic-1', ...input }, actor, { now });
}

/** Apply a write at the current revision with a fresh request id. */
function write(store: DrawsStore, name: string, input: Record<string, unknown>, actor: Actor = person): DrawsOperationAnswer {
  counter += 1;
  const revision = store.read('job-synthetic-1')?.revision;
  return call(store, name, { requestId: `req-${counter}`, baseRevision: revision, ...input }, actor);
}

type WriteResult = { status: string; replayed: boolean; revision: number; baseRevision: number | null; latestRevision: number; data: unknown; book: DrawBook; history: { actor: Actor } | null };

function ok(answer: DrawsOperationAnswer) {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return (answer as Extract<DrawsOperationAnswer, { ok: true }>).result as WriteResult & { data: unknown };
}

function failure(answer: DrawsOperationAnswer, status: number, code: string) {
  assert.equal(answer.ok, false, JSON.stringify(answer));
  const failed = answer as Extract<DrawsOperationAnswer, { ok: false }>;
  assert.equal(failed.error.code, code, JSON.stringify(failed.error));
  assert.equal(drawsHttpStatus(answer), status);
  assert.ok(!/^[a-z_]+$/.test(failed.error.message), `message is words, not a raw code: ${failed.error.message}`);
  return failed.error;
}

function seeded(): DrawsStore {
  const store = freshStore();
  ok(call(store, 'draws.create_book', { requestId: 'create-1', book: syntheticDrawBook() }));
  return store;
}

test('the catalog follows the shared conventions: names, MCP tools, input schemas, app places', () => {
  const names = drawsOperations.map((operation) => operation.name);
  assert.equal(new Set(names).size, names.length);
  for (const name of ['draws.create_book', 'draws.issue_draw', 'draws.add_contingency_row', 'draws.attach_bill', 'draws.get_draw', 'draws.reprint_packet', 'draws.lookup_bills', 'draws.read_bill_document']) {
    assert.ok(names.includes(name), name);
  }
  const catalog = drawsCatalogView();
  for (const entry of catalog) {
    assert.match(entry.mcpTool, /^draws_[a-z_]+$/);
    assert.equal(entry.mcpTool, entry.name.replace('.', '_'));
    assert.ok(entry.description.length > 10 && entry.title.length > 3 && entry.app.length > 3, entry.name);
    assert.equal((entry.inputSchema as { additionalProperties: boolean }).additionalProperties, false);
    if (entry.access === 'write' && entry.revisioned) {
      assert.deepEqual(((entry.inputSchema as { required: string[] }).required).slice(0, 3), ['jobId', 'baseRevision', 'requestId'], entry.name);
    }
  }
  const tax = catalog.find((entry) => entry.name === 'draws.set_tax_rate');
  assert.deepEqual((tax?.inputSchema as { properties: Record<string, { type: unknown }> }).properties.taxRateBps?.type, ['integer', 'null']);
  failure(call(freshStore(), 'draws.nope', {}), 404, 'unknown_operation');
  // The MCP tool name runs the same operation.
  const store = seeded();
  assert.equal(ok(runDrawsOperation(store, 'draws_get_book', { jobId: 'job-synthetic-1' }, agent)).revision, 1);
});

test('actors match the shared shape: kind plus an optional label with spaces', () => {
  assert.deepEqual(validActor({ kind: 'person', label: 'Sample Owner' }), { kind: 'person', label: 'Sample Owner' });
  assert.deepEqual(validActor({ kind: 'agent' }), { kind: 'agent' });
  assert.equal(validActor({ kind: 'robot' }), null);
  assert.equal(validActor({ kind: 'person', label: 7 }), null);
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }, { kind: 'person', label: 'Owner With Spaces' }));
  failure(runDrawsOperation(store, 'draws.create_draft', { jobId: 'job-synthetic-1', requestId: 'r9', baseRevision: 2, drawId: 'd9' }, { kind: 'robot' }), 400, 'invalid_actor');
});

test('unknown or mistyped input fields are refused before anything runs', () => {
  const store = seeded();
  const unknown = failure(write(store, 'draws.create_draft', { drawId: 'd1', colour: 'blue' }), 400, 'invalid_input');
  assert.equal(unknown.details?.field, 'colour');
  failure(write(store, 'draws.set_line_amount', { drawId: 'd1', lineId: 'ln-walls', currentCents: '5' }), 400, 'invalid_input');
  failure(write(store, 'draws.set_line_amount', { drawId: 'd1', lineId: 'ln-walls', currentCents: 1.5 }), 400, 'invalid_input');
  failure(write(store, 'draws.mark_line_done', { lineId: 'ln-walls', done: 'yes' }), 400, 'invalid_input');
  failure(call(store, 'draws.get_book', { extra: 1 }), 400, 'invalid_input');
  assert.equal(store.read('job-synthetic-1')?.revision, 1, 'nothing was saved');
});

test('creating a book is idempotent by request id and refuses a second book', () => {
  const store = freshStore();
  const first = ok(call(store, 'draws.create_book', { requestId: 'create-1', book: syntheticDrawBook() }));
  assert.equal(first.revision, 1);
  assert.equal(first.baseRevision, null);
  const replay = ok(call(store, 'draws.create_book', { requestId: 'create-1', book: syntheticDrawBook() }));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 1);
  failure(call(store, 'draws.create_book', { requestId: 'create-2', book: syntheticDrawBook() }), 409, 'book_exists');
  const changed = syntheticDrawBook();
  changed.customerLabel = 'Changed';
  failure(call(store, 'draws.create_book', { requestId: 'create-1', book: changed }), 409, 'request_id_reused');
  failure(call(freshStore(), 'draws.create_book', { requestId: 'c', book: { ...syntheticDrawBook(), draws: [{}] } }), 422, 'book_not_new');
});

test('writes need a base revision, refuse a stale one with the server revision, and refuse a reused request id', () => {
  const store = seeded();
  failure(call(store, 'draws.create_draft', { requestId: 'r1', drawId: 'd1' }), 428, 'base_revision_required');
  ok(call(store, 'draws.create_draft', { requestId: 'r1', baseRevision: 1, drawId: 'd1' }));
  const stale = failure(call(store, 'draws.set_tax_rate', { requestId: 'r2', baseRevision: 1, drawId: 'd1', taxRateBps: 0 }), 409, 'stale_base_revision');
  assert.deepEqual(stale.details, { baseRevision: 1, serverRevision: 2 });
  failure(call(store, 'draws.create_draft', { requestId: 'r1', baseRevision: 1, drawId: 'd-other' }), 409, 'request_id_reused');
  failure(call(store, 'draws.create_draft', { requestId: 'r1', baseRevision: 1, drawId: 'd1' }, agent), 409, 'request_id_reused');
  const replay = ok(call(store, 'draws.create_draft', { requestId: 'r1', baseRevision: 1, drawId: 'd1' }));
  assert.equal(replay.replayed, true);
  assert.equal(store.read('job-synthetic-1')?.revision, 2, 'the replay applied nothing');
  failure(call(store, 'draws.create_draft', { requestId: '../escape', baseRevision: 2, drawId: 'd9' }), 400, 'invalid_input');
});

test('the full acceptance flow through operations, with person and agent attribution', () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  ok(write(store, 'draws.set_tax_rate', { drawId: 'd1', taxRateBps: 0 }, agent));
  ok(write(store, 'draws.set_line_amount', { drawId: 'd1', lineId: 'ln-foundation', currentCents: 800_000 }));
  const firstIssue = ok(write(store, 'draws.issue_draw', { drawId: 'd1' }, agent));
  const firstSnapshot = (firstIssue.data as { snapshot: DrawPacketSnapshot }).snapshot;
  assert.equal((firstIssue.data as { chargeId: string }).chargeId, chargeIdFor('job-synthetic-1', 'd1'));
  assert.deepEqual(firstIssue.history?.actor, agent);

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
  failure(call(store, 'draws.issue_draw', { requestId: 'issue-2', baseRevision: base, drawId: 'd1' }, agent), 409, 'stale_base_revision');
  // Retrying at the fresh revision finds the Draw already issued instead of issuing it twice.
  failure(write(store, 'draws.issue_draw', { drawId: 'd1' }, agent), 409, 'draw_already_issued');

  const record = store.read('job-synthetic-1');
  assert.equal(record?.book.draws.filter((draw) => draw.status === 'issued').length, 1);
  const ledger = (ok(call(store, 'draws.get_book', {})).data as { contingency: { issuedCents: number; remainingCents: number } }).contingency;
  assert.equal(ledger.issuedCents, 120_000);
  assert.equal(ledger.remainingCents, 380_000);
  const snapshot = first.data as { snapshot: DrawPacketSnapshot; chargeId: string };
  assert.equal(snapshot.snapshot.chargeId, snapshot.chargeId);
  assert.equal(snapshot.snapshot.totals.taxCents, 9_900);
  assert.equal(record?.history.filter((entry) => entry.operation === 'draws.issue_draw').length, 1);
});

test('tax: a Draw with no tax choice cannot be issued through operations', () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  ok(write(store, 'draws.set_line_amount', { drawId: 'd1', lineId: 'ln-walls', currentCents: 10_000 }));
  failure(write(store, 'draws.issue_draw', { drawId: 'd1' }), 422, 'tax_rate_missing');
  failure(write(store, 'draws.set_tax_rate', { drawId: 'd1', taxRateBps: 82_500 }), 400, 'invalid_input');
  ok(write(store, 'draws.set_tax_rate', { drawId: 'd1', taxRateBps: 0 }));
  ok(write(store, 'draws.issue_draw', { drawId: 'd1' }));
  failure(call(store, 'draws.reprint_packet', { drawId: 'missing' }), 404, 'unknown_draw');
});

test('a huge cost typo is refused at write time and every Draw stays readable', () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  // $10,000,000,000,000 at 20% markup: cost × 12000 is past the safe-integer range.
  const typo = 1_000_000_000_000_000;
  failure(write(store, 'draws.set_manual_cost', { lineId: 'ln-foundation', manualCostCents: typo }), 422, 'amount_out_of_range');
  failure(write(store, 'draws.set_cost_override', { lineId: 'ln-foundation', overrideCostCents: typo }), 422, 'amount_out_of_range');
  failure(write(store, 'draws.register_bill', { source: 'synthetic_feed', bill: { billId: 'big', vendorLabel: 'V', billNumber: '1', description: 'x', amountCents: Number.MAX_SAFE_INTEGER } }), 422, 'amount_out_of_range');
  assert.equal(store.read('job-synthetic-1')?.revision, 2, 'none of the refused writes was saved');
  ok(call(store, 'draws.get_draw', { drawId: 'd1' }));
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
  // Punctuation and spacing in the bill number do not hide a duplicate.
  failure(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'u3', vendorLabel: 'sample  concrete', billNumber: 'C 1', description: 'Footing pour', amountCents: 50_000 } }), 409, 'duplicate_bill');
  // A wrong field type is a refusal with a code, not a crash.
  failure(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'u4', vendorLabel: 'Other', billNumber: 'X-9', description: 42, amountCents: 1 } }), 422, 'bill_field_invalid');
  const unresolved = ok(call(store, 'draws.unresolved_costs', {})).data as { totalCents: number };
  assert.equal(unresolved.totalCents, 50_000);
  const found = ok(call(store, 'draws.lookup_bills', { query: 'footing' })).data as { billId: string }[];
  assert.deepEqual(found.map((bill) => bill.billId), ['u1']);
  ok(write(store, 'draws.attach_bill', { billId: 'u1', lineId: 'ln-foundation' }));
  assert.equal((ok(call(store, 'draws.unresolved_costs', {})).data as { totalCents: number }).totalCents, 0);
});

test('an uploaded bill file is stored by SHA-256, read back, and deduplicated', () => {
  const store = seeded();
  const bytes = Buffer.from('%PDF-1.4 synthetic bill SL-1001\n');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const document = { fileName: 'sl-1001.pdf', mediaType: 'application/pdf', byteLength: bytes.length, sha256 };
  const bill = { billId: 'u1', vendorLabel: 'Sample Lumber', billNumber: 'SL-1001', description: 'Studs', amountCents: 12_345, documentSha256: sha256, document };
  ok(write(store, 'draws.register_bill', { source: 'manual_upload', bill, documentBase64: bytes.toString('base64') }));
  const read = ok(call(store, 'draws.read_bill_document', { billId: 'u1' })).data as { bytesBase64: string; sha256: string; document: unknown };
  assert.equal(read.sha256, sha256);
  assert.deepEqual(Buffer.from(read.bytesBase64, 'base64'), bytes);
  assert.deepEqual(read.document, document);

  // Same file again under a new bill number: refused as the same document.
  failure(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { ...bill, billId: 'u2', billNumber: 'OTHER' }, documentBase64: bytes.toString('base64') }), 409, 'duplicate_bill');
  // SL1001 vs SL-1001 from the same vendor and amount: refused.
  failure(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'u3', vendorLabel: 'Sample Lumber', billNumber: 'SL1001', description: 'Studs', amountCents: 12_345 } }), 409, 'duplicate_bill');
  // Bytes that do not match the declared fingerprint are refused and not stored.
  const other = Buffer.from('different');
  failure(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { ...bill, billId: 'u4', billNumber: 'N-4' }, documentBase64: other.toString('base64') }), 422, 'document_digest_mismatch');
  assert.equal(store.readBillDocument('job-synthetic-1', createHash('sha256').update(other).digest('hex')), null);
  // Not base64, empty, and file details without bytes are refused.
  failure(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'u5', vendorLabel: 'V', billNumber: '5', description: '', amountCents: 1 }, documentBase64: 'abc$' }), 400, 'invalid_input');
  failure(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'u6', vendorLabel: 'V', billNumber: '6', description: '', amountCents: 1 }, documentBase64: '' }), 422, 'document_empty');
  failure(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'u7', vendorLabel: 'V', billNumber: '7', description: '', amountCents: 1, document } }), 422, 'document_invalid');
  failure(write(store, 'draws.register_bill', { source: 'synthetic_feed', bill: { billId: 'u8', vendorLabel: 'V', billNumber: '8', description: '', amountCents: 1 }, documentBase64: other.toString('base64') }), 400, 'invalid_input');
  const tooLarge = 'A'.repeat(Math.ceil((8 * 1024 * 1024 + 3) / 3) * 4);
  failure(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'u9', vendorLabel: 'V', billNumber: '9', description: '', amountCents: 1 }, documentBase64: tooLarge }), 400, 'invalid_input');
});

/** The screen's server mode, wired to these operations the way the app will wire it. */
function serverHandler(store: DrawsStore, actor: Actor): CommandHandler {
  return (request) => {
    const { name, input } = operationRequestFor('job-synthetic-1', request);
    return resultFromOperationAnswer(runDrawsOperation(store, name, input, actor, { now }));
  };
}

test('the Draws screen in server mode keeps the request id and base revision, and a stale issue is never shown as issued', async () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  ok(write(store, 'draws.set_tax_rate', { drawId: 'd1', taxRateBps: 0 }));
  ok(write(store, 'draws.set_line_amount', { drawId: 'd1', lineId: 'ln-walls', currentCents: 100_000 }));
  const loaded = store.read('job-synthetic-1');
  assert.ok(loaded);
  let state: ScreenState = { book: loaded.book, revision: loaded.revision };
  const seen: { requestId: string; baseRevision: number | null }[] = [];
  const handler = serverHandler(store, person);
  const recording: CommandHandler = (request, preview) => {
    seen.push({ requestId: request.requestId, baseRevision: request.baseRevision });
    return handler(request, preview);
  };

  // Someone else saves first, so the screen's base revision is stale.
  ok(write(store, 'draws.mark_line_done', { lineId: 'ln-grading', done: true }, agent));
  const refused = await runScreenCommand(state, { type: 'issue_draw', drawId: 'd1' }, { actor: person, onCommand: recording, requestId: 'issue-from-screen' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'stale_base_revision');
  assert.match(refused.error ?? '', /newer version/);
  assert.equal(refused.state.book.draws[0]?.status, 'draft', 'a refused issue is never shown as issued');
  assert.deepEqual(seen[0], { requestId: 'issue-from-screen', baseRevision: loaded.revision });
  assert.equal(store.read('job-synthetic-1')?.book.draws[0]?.status, 'draft');

  // After reloading the current revision the issue goes through and the screen shows the server's charge.
  const fresh = store.read('job-synthetic-1');
  assert.ok(fresh);
  state = { book: fresh.book, revision: fresh.revision };
  const issued = await runScreenCommand(state, { type: 'issue_draw', drawId: 'd1' }, { actor: person, onCommand: recording, now: () => '2099-01-01T00:00:00.000Z' });
  assert.equal(issued.ok, true, issued.error ?? '');
  const issue = issued.state.book.draws[0]?.issue;
  assert.equal(issue?.chargeId, chargeIdFor('job-synthetic-1', 'd1'), 'server charge id, not a local one');
  assert.equal(issue?.issuedAt, now(), 'server issue time, not the screen clock');
  assert.deepEqual(issue?.snapshot, store.read('job-synthetic-1')?.book.draws[0]?.issue?.snapshot, 'the server frozen packet');
  assert.equal(issued.state.revision, store.read('job-synthetic-1')?.revision);

  // A handler that throws (server down) changes nothing on screen.
  const down = await runScreenCommand(issued.state, { type: 'create_draft', drawId: 'd2' }, { actor: person, onCommand: () => { throw new Error('offline'); } });
  assert.equal(down.code, 'server_unreachable');
  assert.equal(down.state, issued.state);
});

test('the store survives reopening and refuses a damaged id', () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  const reopened = createDrawsStore(store.directory);
  assert.equal(reopened.read('job-synthetic-1')?.revision, 2);
  assert.throws(() => reopened.read('../x'), /invalid_id/);
});
