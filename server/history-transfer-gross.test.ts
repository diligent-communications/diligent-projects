// Gross-only Draw carryover: a history whose source records hold the submitted gross but not every original or tax
// split is carried with those gaps stated, never filled. The ledger matches the complete history to the cent, refusals
// write nothing, a replay writes nothing, a backup and a fresh store reopen the working draft and explicit
// `transfer.carriedDraftId` (string or null) exactly, and no path shows, makes or invoices paper for a missing original.
// Because the gaps leave the basis unsettled, the job's billing is held: the saved draft is kept as saved and nothing
// issues or signs. Synthetic job "Cedar" only, in disposable stores.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { cedarEstimateImport, cedarGrossHistory, cedarHistory, cedarJobId, files, grossOnlyFiles } from '../checks/history-transfer-fixture.ts';
import { buildDraftPacketPreview } from '../src/draws/packet.ts';
import { splitGrossCents } from '../src/draws/line-tax.ts';
import type { Actor, DrawBook } from '../src/draws/model.ts';
import { billingStoreFor } from './billing-store.ts';
import { catchUpDrawInvoices } from './draw-invoices.ts';
import { drawsStoreFor } from './draws-store.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';

const agent: Actor = { kind: 'agent', label: 'Synthetic transfer agent' };
const jobId = cedarJobId;
const now = '2026-12-06T12:00:00.000Z';
const today = '2026-12-06';
type Row = Record<string, any>;

function storeBytes(directory: string) {
  const kept: Record<string, string> = {};
  for (const name of readdirSync(directory, { recursive: true }) as string[]) {
    const path = join(directory, name);
    if (statSync(path).isFile()) kept[name] = readFileSync(path, 'base64');
  }
  return kept;
}

function ok(answer: OperationAnswer): Row {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  return answer.result as Row;
}

function refused(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false, `should be refused with ${code}`);
  if (!answer.ok) assert.equal(answer.error.code, code, `${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  return answer.ok ? null : answer.error;
}

function open(store: JobStore) {
  const run = (name: string, input: Row, owner = true) => runOperation(store, name, input, agent, () => now, () => today, owner);
  const call = (name: string, input: Row = {}) => run(name, { jobId, ...input });
  const record = () => drawsStoreFor(store).read(jobId)!;
  const write = (name: string, input: Row = {}) => call(name, { baseRevision: record().revision, requestId: `${name}-${record().revision}`, ...input });
  return { store, run, call, record, write };
}

/** A disposable store with the synthetic estimate and only the originals the given names list kept. */
function setup(t: TestContext, kept: readonly (keyof typeof files)[] = grossOnlyFiles) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-gross-transfer-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const s = open(createJobStore(directory));
  const revision = ok(s.run('estimate.import', cedarEstimateImport())).revision as number;
  for (const name of kept) {
    const file = files[name]!;
    ok(s.call('draws.keep_history_original', { sha256: file.document.sha256, byteLength: file.document.byteLength, documentBase64: file.bytes.toString('base64') }));
  }
  const check = (history: Row = cedarGrossHistory()) => s.call('draws.check_history', { expectedEstimateRevision: revision, history });
  const importIt = (requestId: string, history: Row = cedarGrossHistory()) =>
    s.call('draws.import_history', { requestId, expectedEstimateRevision: revision, reviewedDigest: ok(check(history)).historyDigest, history });
  return { ...s, directory, revision, check, importIt };
}

/** The ledger figures a reviewer reconciles, without the evidence fields that differ by design. */
function ledger(expected: Row) {
  return {
    lines: expected.lines, changeOrders: expected.changeOrders, contingency: expected.contingency,
    draft: expected.draft && { ...expected.draft, blockers: expected.draft.blockers.filter((code: string) => code !== 'carried_billing_held') },
    draws: expected.draws.map((draw: Row) => [draw.drawId, draw.drawNumber, draw.submittedOn, draw.totalCents, draw.priorBilledCents, draw.billedToDateCents, draw.leftToBillCents]),
  };
}

test('a gross-only history reconciles to the same cents as the complete one and states each gap, never a zero', (t) => {
  const s = setup(t);
  const gross = ok(s.check()).expected;
  const complete = setup(t, Object.keys(files) as (keyof typeof files)[]);
  const full = ok(complete.check(cedarHistory())).expected;

  assert.deepEqual(ledger(gross), ledger(full), 'same gross arithmetic: prior billed, left, change order, Contingency and draft');
  assert.deepEqual(full.evidenceGaps, [], 'the complete history states no gap');
  assert.equal(full.billingHold, null, 'the complete history is not held');
  assert.deepEqual(gross.billingHold, { reason: 'contract_and_funding_basis_pending', because: ['original_unavailable', 'tax_split_unstated'] });
  assert.deepEqual(full.draws.map((draw: Row) => draw.taxSplit), ['stated', 'stated', 'stated']);

  // A Draw with no stated split keeps no present-day tax choice, so Projects makes no tax figure for it to compare.
  assert.deepEqual(gross.draws.map((draw: Row) => draw.rebuildTaxCents), [null, null, 53273]);
  assert.deepEqual(full.draws.map((draw: Row) => draw.rebuildTaxCents), [40385, 60521, 53273]);
  assert.deepEqual(gross.draws.map((draw: Row) => [draw.drawNumber, draw.taxSplit, draw.subtotalCents, draw.taxCents, draw.taxDifferenceCents]), [
    [1, 'unavailable', null, null, null],
    [2, 'unavailable', null, null, null],
    [3, 'stated', 670727, 53273, 0],
  ]);
  assert.deepEqual(gross.evidenceGaps, [
    { drawNumber: 1, version: 'current', submittedOn: '2026-09-15', missing: 'original', sourceRevision: 'synthetic-rev-d1', evidence: 'Synthetic gross archive, Draw 1 row' },
    { drawNumber: 1, version: 'current', submittedOn: '2026-09-15', missing: 'tax_split' },
    { drawNumber: 2, version: 'current', submittedOn: '2026-10-15', missing: 'tax_split' },
    { drawNumber: 2, version: 'earlier', submittedOn: '2026-10-10', missing: 'original', sourceRevision: 'synthetic-rev-d2-v1', evidence: 'Synthetic revision log, Draw 2 first version' },
  ]);
  assert.deepEqual(gross.draws[0].original, { unavailable: true, sourceRevision: 'synthetic-rev-d1', evidence: 'Synthetic gross archive, Draw 1 row' });
  assert.deepEqual(gross.draws[1].earlierVersions, [{ submittedOn: '2026-10-10', customerChargeCents: 780000,
    original: { unavailable: true, sourceRevision: 'synthetic-rev-d2-v1', evidence: 'Synthetic revision log, Draw 2 first version' } }]);
  assert.deepEqual(gross.draft, { drawId: 'draw-4', numberWhenIssued: 4, totalCents: 213624, blockers: ['carried_billing_held', 'contract_not_signed'] }, 'held, then the existing gates');

  const imported = ok(s.importIt('gross-1'));
  assert.equal(imported.replayed, false);
  const { book } = s.record();
  assert.equal(book.transfer!.carriedDraftId, 'draw-4', 'held gross import explicitly names carried working draft ID');
  const [d1, d2, d3, d4] = book.draws;
  assert.deepEqual(d1!.issue!.original, { unavailable: true, sourceRevision: 'synthetic-rev-d1', evidence: 'Synthetic gross archive, Draw 1 row' });
  assert.deepEqual([d1!.issue!.snapshot.totals.subtotalCents, d1!.issue!.snapshot.totals.taxCents, d1!.issue!.snapshot.totals.customerChargeCents], [null, null, 579900]);
  assert.equal((d2!.issue!.original as Row).sha256, files.d2!.document.sha256);
  assert.deepEqual(d2!.priorIssues!.map((prior) => [prior.issueDate, prior.customerChargeCents, prior.original]), [
    ['2026-10-10', 780000, { unavailable: true, sourceRevision: 'synthetic-rev-d2-v1', evidence: 'Synthetic revision log, Draw 2 first version' }],
  ]);
  assert.deepEqual([d3!.issue!.snapshot.totals.subtotalCents, d3!.issue!.snapshot.totals.taxCents], [670727, 53273]);
  for (const draw of [d1, d2, d3]) {
    assert.equal(draw!.issue!.invoiceId, undefined, 'no invoice');
    assert.equal(draw!.issue!.paper, undefined, 'no Projects paper');
  }
  assert.deepEqual([d4!.drawId, d4!.status], ['draw-4', 'draft'], 'Draw 4 is restored as an unissued draft');
  assert.equal(readdirSync(s.directory).includes('billing.json'), false, 'no Billing record');

  // Complete unheld transfer leaves both billingHold and carriedDraftId absent.
  ok(complete.importIt('full-1', cedarHistory()));
  assert.equal(Object.hasOwn(complete.record().book.transfer!, 'billingHold'), false);
  assert.equal(Object.hasOwn(complete.record().book.transfer!, 'carriedDraftId'), false);

  // The earlier version is a version of Draw 2, not billing: it is counted once, as Draw 2's 794125.
  const preview = buildDraftPacketPreview(book as DrawBook, 'draw-4');
  assert.deepEqual([preview.drawNumber, preview.totals.priorBilledCents, preview.totals.billedToDateCents, preview.totals.balanceCents], [4, 2098025, 2311649, 125000]);
});

test('every gross-only refusal is named and writes nothing; missing evidence is never inferred', (t) => {
  const s = setup(t);
  const unavailable = { unavailable: true, sourceRevision: 'synthetic-rev-x', evidence: 'Synthetic gross archive row' };
  const cases: [string, (history: Row) => void, string, Row?][] = [
    ['half a tax split', (h) => { h.draws[0].subtotalCents = 539515; }, 'history_totals', { reason: 'split_partial', field: 'history.draws[0].subtotalCents' }],
    ['a tax with no subtotal', (h) => { h.draws[2].subtotalCents = null; }, 'history_totals', { reason: 'split_partial' }],
    ['a stated split that does not add up', (h) => { h.draws[2].taxCents += 1; }, 'history_totals'],
    ['gross rows that do not add up', (h) => { h.draws[0].customerChargeCents += 1; }, 'history_totals'],
    ['a missing split left out instead of stated as null', (h) => { delete h.draws[0].taxCents; delete h.draws[0].subtotalCents; }, 'invalid_input'],
    ['an original left out instead of stated as unavailable', (h) => { delete h.draws[0].original; }, 'invalid_input'],
    ['an original given as null', (h) => { h.draws[0].original = null; }, 'invalid_input'],
    ['unavailable: false', (h) => { h.draws[0].original = { ...unavailable, unavailable: false }; }, 'invalid_input'],
    ['no source revision', (h) => { const { sourceRevision: _r, ...rest } = unavailable; h.draws[0].original = rest; }, 'invalid_input'],
    ['no evidence for the gross', (h) => { const { evidence: _e, ...rest } = unavailable; h.draws[0].original = rest; }, 'invalid_input'],
    ['a file named on an unavailable original', (h) => { h.draws[0].original = { ...unavailable, fileName: 'x.pdf' }; }, 'invalid_input'],
    ['another Draw’s file standing in for Draw 1', (h) => { h.draws[0].original = files.d2!.document; }, 'history_original', { reason: 'reused', drawNumber: 2, alsoDrawNumber: 1 }],
    ['an earlier version’s file standing in for the submission', (h) => { h.draws[2].original = files['d3-v1']!.document; }, 'history_original', { reason: 'reused' }],
    ['a file the source has but Projects was not given', (h) => { h.draws[0].original = files.d1!.document; }, 'history_original', { reason: 'missing' }],
    ['issued billing past an approval', (h) => { h.draws[2].entries[0].currentCents += 1; h.draws[2].customerChargeCents += 1; h.draws[2].subtotalCents += 1; }, 'history_over_approved'],
    ['a change order with no approval date', (h) => { delete h.changeOrders[0].approvedOn; }, 'history_change_order'],
    ['issued Contingency past the pool', (h) => { h.contingencyFundedCents = 60000; }, 'history_over_approved'],
  ];
  const before = storeBytes(s.directory);
  for (const [name, change, code, details] of cases) {
    const history = cedarGrossHistory();
    change(history);
    const error = refused(s.check(history), code)!;
    for (const [key, value] of Object.entries(details ?? {})) assert.deepEqual(error.details![key], value, `${name}: ${key}`);
    const imported = s.call('draws.import_history', { requestId: `bad-${cases.findIndex((item) => item[0] === name)}`, expectedEstimateRevision: s.revision, reviewedDigest: 'b'.repeat(64), history });
    assert.equal(imported.ok, false, name);
    assert.deepEqual(storeBytes(s.directory), before, `${name} writes nothing`);
  }
});

test('replay writes nothing, a changed body under the same request and a second transfer are refused', (t) => {
  const s = setup(t);
  const first = ok(s.importIt('gross-1'));
  const bytes = storeBytes(s.directory);
  const replay = ok(s.call('draws.import_history', { requestId: 'gross-1', expectedEstimateRevision: s.revision, reviewedDigest: first.data.historyDigest, history: cedarGrossHistory() }));
  assert.equal(replay.replayed, true);
  assert.deepEqual(storeBytes(s.directory), bytes);
  const changed = cedarGrossHistory();
  changed.draws[0].original.evidence = 'A different synthetic archive row';
  refused(s.call('draws.import_history', { requestId: 'gross-1', expectedEstimateRevision: s.revision, reviewedDigest: first.data.historyDigest, history: changed }), 'request_id_reused');
  refused(s.call('draws.import_history', { requestId: 'gross-2', expectedEstimateRevision: s.revision, reviewedDigest: first.data.historyDigest, history: cedarGrossHistory() }), 'book_exists');
  assert.deepEqual(storeBytes(s.directory), bytes);
});

test('a Draw carried without its original offers no substitute: no read, reprint, paper, reopen or invoice', (t) => {
  const s = setup(t);
  ok(s.importIt('gross-1'));
  const records = () => { const { 'wording.json': _wording, ...rest } = storeBytes(s.directory); return rest; };
  const before = records();

  const read = refused(s.call('draws.read_history_original', { drawId: 'draw-1' }), 'history_original_unavailable')!;
  assert.deepEqual(read.details, { drawId: 'draw-1', drawNumber: 1, sourceRevision: 'synthetic-rev-d1', reason: 'not_in_source' });
  assert.equal(httpStatus({ ok: false, operation: 'draws.read_history_original', error: read }), 404);
  assert.match(read.message, /no file for revision synthetic-rev-d1/);
  refused(s.call('draws.read_history_original', { drawId: 'draw-2', sha256: files.d1!.document.sha256 }), 'unknown_document');
  const filed = ok(s.call('draws.read_history_original', { drawId: 'draw-2' })).data;
  assert.deepEqual(Buffer.from(filed.bytesBase64, 'base64'), files.d2!.bytes, 'a verified original is still read byte for byte');

  const reprint = refused(s.call('draws.reprint_packet', { drawId: 'draw-1' }), 'draw_transferred_original')!;
  assert.deepEqual(reprint.details, { drawId: 'draw-1', drawNumber: 1, originalUnavailable: true, sourceRevision: 'synthetic-rev-d1' });
  refused(s.call('paper.draw', { drawId: 'draw-1' }), 'paper_not_kept');
  refused(s.write('draws.reopen_draw', { drawId: 'draw-1' }), 'invoice_not_void');
  const caughtUp = catchUpDrawInvoices(billingStoreFor(s.store), drawsStoreFor(s.store), now);
  assert.deepEqual([caughtUp.issued, caughtUp.failed], [[], []]);
  assert.deepEqual(records(), before, 'refusals change nothing');
});

test('backup and a fresh store reopen the working draft and explicit carriedDraftId exactly; the kept originals stay guarded', (t) => {
  const s = setup(t);
  ok(s.importIt('gross-1'));
  ok(s.write('draws.set_line_note', { drawId: 'draw-4', lineId: 'roof', note: 'Synthetic note before backup' }));
  const before = s.record();
  const gate = ok(s.call('draws.get_draw', { drawId: 'draw-4' })).data;

  const manifest = ok(s.run('backup.export', {}));
  const paths = (manifest.entries as Row[]).map((entry) => entry.path as string);
  for (const name of grossOnlyFiles) assert.ok(paths.includes(`bill-documents/${jobId}/${files[name]!.document.sha256}`), name);
  assert.equal(paths.some((path) => path.includes(files.d1!.document.sha256)), false, 'nothing is backed up for an original the source does not hold');

  // Restore every entry into a new folder through backup.read_entry, then open a new store there (a restart).
  const restored = mkdtempSync(join(tmpdir(), 'projects-gross-restored-'));
  t.after(() => rmSync(restored, { recursive: true, force: true }));
  for (const entry of manifest.entries as Row[]) {
    const { bytesBase64 } = ok(s.run('backup.read_entry', { path: entry.path, sha256: entry.sha256 }));
    mkdirSync(dirname(join(restored, entry.path)), { recursive: true });
    writeFileSync(join(restored, entry.path), Buffer.from(bytesBase64, 'base64'));
  }
  const r = open(createJobStore(restored));
  const after = r.record();
  assert.deepEqual(after.book, before.book, 'the book, with its gaps and draft, reopens exactly');
  assert.equal(after.book.transfer?.carriedDraftId, 'draw-4');
  assert.equal(after.revision, before.revision);
  assert.deepEqual(ok(r.call('draws.get_draw', { drawId: 'draw-4' })).data, gate, 'Draw 4 reopens with the same totals and gates');
  assert.deepEqual(buildDraftPacketPreview(after.book as DrawBook, 'draw-4').totals, buildDraftPacketPreview(before.book as DrawBook, 'draw-4').totals);
  assert.deepEqual(Buffer.from(ok(r.call('draws.read_history_original', { drawId: 'draw-3', sha256: files['d3-v1']!.document.sha256 })).data.bytesBase64, 'base64'), files['d3-v1']!.bytes);
  refused(r.call('draws.read_history_original', { drawId: 'draw-1' }), 'history_original_unavailable');
  ok(r.write('draws.set_line_amount', { drawId: 'draw-4', lineId: 'roof', currentCents: 149000 }));
  assert.equal(r.record().book.draws.find((draw) => draw.drawId === 'draw-4')!.entries.find((entry) => entry.lineId === 'roof')!.currentCents, 149000, 'reversible within-limit open draft amount stays workable');

  // A kept original that goes missing still stops the backup by name; the unavailable ones never do.
  unlinkSync(join(s.directory, 'bill-documents', jobId, files.d2!.document.sha256));
  assert.equal(refused(s.run('backup.export', {}), 'backup_incomplete_draw_original')!.details!.drawNumber, 2);
});

test('saved draft amounts past a limit are kept and listed as held, and rely on the named-draft preservation guard', (t) => {
  const s = setup(t);
  const history = cedarGrossHistory();
  history.draft.entries[0].currentCents = 149500;
  history.contingencyFundedCents = 70000;
  history.draws.forEach((draw: Row) => { draw.contingencyFundedThen = 70000; });
  const expected = ok(s.check(history)).expected;
  assert.deepEqual(expected.draft.heldRows, [{ lineId: 'roof', savedCents: 149500, maxCurrentCents: 149499 }, { lineId: null, savedCents: 10000, maxCurrentCents: 5000 }]);
  assert.deepEqual(expected.billingHold.because, ['original_unavailable', 'tax_split_unstated', 'held_draft_amounts']);
  assert.ok(expected.draft.blockers.includes('line_ceiling_exceeded') && expected.draft.blockers.includes('contingency_overdraw'), 'the limits still block');
  ok(s.call('draws.import_history', { requestId: 'held-1', expectedEstimateRevision: s.revision, reviewedDigest: ok(s.check(history)).historyDigest, history }));
  assert.equal(s.record().book.transfer?.carriedDraftId, 'draw-4');
  const draft = s.record().book.draws.find((draw) => draw.drawId === 'draw-4')!;
  assert.equal(draft.status, 'draft');
  assert.equal(draft.entries.find((entry) => entry.lineId === 'roof')!.currentCents, 149500, 'kept exactly as saved');
  assert.equal(ok(s.call('draws.get_book')).data.book.draws.filter((draw: Row) => draw.status === 'issued').length, 3, 'a draft is never prior billing');
  const beforeRefusal = storeBytes(s.directory);
  refused(s.write('draws.set_line_amount', { drawId: 'draw-4', lineId: 'roof', currentCents: 149000 }), 'carried_billing_held');
  refused(s.write('draws.remove_contingency_row', { drawId: 'draw-4', rowId: 'r3' }), 'carried_billing_held');
  refused(s.write('draws.remove_draft', { drawId: 'draw-4' }), 'carried_billing_held');
  assert.deepEqual(storeBytes(s.directory), beforeRefusal, 'refused overwrites and deletion leave held draft untouched');
});

test('held gross-only import with draft: null persists carriedDraftId: null and allows scratch creation, edit, restart and deletion', (t) => {
  const s = setup(t);
  const history = cedarGrossHistory();
  history.draft = null;
  ok(s.importIt('gross-no-draft', history));

  // Verify raw persisted draws.json explicitly holds carriedDraftId: null (not omitted).
  const raw = JSON.parse(readFileSync(join(s.directory, 'draws.json'), 'utf8')) as Row;
  assert.equal(Object.hasOwn(raw.jobs[jobId].book.transfer, 'carriedDraftId'), true);
  assert.equal(raw.jobs[jobId].book.transfer.carriedDraftId, null);

  // Create scratch draft, edit amount & Contingency row, reopen fresh store (restart), edit and delete.
  ok(s.write('draws.create_draft', { drawId: 'scratch-cedar-gross' }));
  ok(s.write('draws.set_line_amount', { drawId: 'scratch-cedar-gross', lineId: 'roof', currentCents: 50000 }));
  const restarted = open(createJobStore(s.directory));
  assert.equal(restarted.record().book.transfer?.carriedDraftId, null);
  assert.equal(restarted.record().book.draws.find((d) => d.drawId === 'scratch-cedar-gross')?.entries.find((e) => e.lineId === 'roof')?.currentCents, 50000);
  ok(restarted.write('draws.set_line_amount', { drawId: 'scratch-cedar-gross', lineId: 'roof', currentCents: 25000 }));
  ok(restarted.write('draws.remove_draft', { drawId: 'scratch-cedar-gross' }));
  assert.equal(restarted.record().book.draws.some((d) => d.drawId === 'scratch-cedar-gross'), false);
});

test('billing and contract signing stay held on a gross-only carryover: Draw 4 does not issue and nothing is written', (t) => {
  const s = setup(t);
  ok(s.importIt('gross-1'));
  const before = storeBytes(s.directory);
  const held = refused(s.write('draws.issue_draw', { drawId: 'draw-4', issueDate: today }), 'carried_billing_held')!;
  assert.deepEqual(held.details!.blockers, ['carried_billing_held', 'contract_not_signed']);
  refused(s.write('contract.record_signed', { signedBy: 'Synthetic Cedar Customer', signedOn: '2026-12-01' }), 'carried_billing_held');
  refused(s.write('contract.record_signed', {
    signedBy: 'Synthetic Cedar Customer', signedOn: '2026-12-01',
    document: { fileName: 'synthetic-signed.pdf', mediaType: 'application/pdf' },
    documentBase64: Buffer.from('%PDF-1.4\n% Synthetic signed attempt\n%%EOF\n').toString('base64'),
  }), 'carried_billing_held');
  refused(s.call('paper.contract', {}), 'carried_billing_held');
  refused(s.call('paper.draw', { drawId: 'draw-4' }), 'carried_billing_held');
  assert.deepEqual(storeBytes(s.directory), before, 'every held refusal writes nothing');
  assert.deepEqual(ok(s.call('draws.get_draw', { drawId: 'draw-4' })).data.blockers, ['carried_billing_held', 'contract_not_signed']);
  assert.equal(readdirSync(s.directory).includes('billing.json'), false, 'no invoice');
});

/** Profit facts a reviewer reads from draws.get_draw for each line, next to the exact gross figures. */
function profitRows(s: ReturnType<typeof open>, costs: Record<string, [number, number | null]>): Record<string, Row> {
  for (const [lineId, [manualCostCents, overrideCostCents]] of Object.entries(costs)) {
    ok(s.write('draws.set_manual_cost', { lineId, manualCostCents }));
    if (overrideCostCents != null) ok(s.write('draws.set_cost_override', { lineId, overrideCostCents }));
  }
  const rows = ok(s.call('draws.get_draw', { drawId: 'draw-4' })).data.helperRows as Row[];
  return Object.fromEntries(rows.filter((row) => row.lineId in costs).map((row) => [row.lineId, {
    gross: [row.priorBilledCents, row.actualDrawCents, row.toDateCents], profit: row.profitToDateCents, basisProfit: row.basisProfitToDateCents, status: row.status.label,
  }]));
}

const net = (gross: number) => splitGrossCents(gross, 825).netCents;

test('carried gross with no stated tax split leaves profit Not calculated; stated and non-taxable history still nets exactly', (t) => {
  const costs: Record<string, [number, number | null]> = { demo: [90000, null], roof: [400000, 450000], permit: [30000, null] };
  const complete = setup(t, Object.keys(files) as (keyof typeof files)[]);
  ok(complete.importIt('complete-1', cedarHistory()));
  const full = profitRows(complete, costs);
  const fullGross = new Map(Object.entries(full as Record<string, Row>).map(([lineId, row]) => [lineId, row.gross]));
  const roofBasis = net(200000) + net(300000) + net(149499);
  assert.deepEqual(full, {
    demo: { gross: [129900, 0, 129900], profit: net(129900) - 90000, basisProfit: null, status: full.demo!.status },
    roof: { gross: [500000, 149499, 649499], profit: roofBasis - 400000, basisProfit: roofBasis - 450000, status: full.roof!.status },
    permit: { gross: [50000, 0, 50000], profit: 20000, basisProfit: null, status: full.permit!.status },
  }, 'a complete history nets each stated Draw at its rate, and an explicitly non-taxable line keeps its gross as net');
  for (const row of Object.values(full)) assert.notEqual(row.status, 'Not calculated');

  // Draws 1 and 2 state only the gross: the tax inside it is unknown, so profit on any line they billed is not calculated.
  const gross = setup(t);
  ok(gross.importIt('gross-1'));
  const held = profitRows(gross, costs);
  for (const lineId of Object.keys(costs)) {
    assert.deepEqual(held[lineId], { gross: fullGross.get(lineId), profit: null, basisProfit: null, status: 'Not calculated' }, `${lineId}: gross kept, profit unknown`);
  }

  // Draw 2 with its split stated: roof's history is known again and nets exactly as in the complete history.
  const partial = setup(t);
  const history = cedarGrossHistory();
  Object.assign(history.draws[1], { subtotalCents: 733605, taxCents: 60520 });
  ok(partial.importIt('partial-1', history));
  const mixed = profitRows(partial, costs);
  assert.deepEqual(mixed.roof, full.roof, 'stated history nets exactly');
  assert.deepEqual([mixed.demo!.profit, mixed.permit!.profit, mixed.demo!.status, mixed.permit!.status], [null, null, 'Not calculated', 'Not calculated'],
    'Draw 1 still states no split, so its lines stay unknown, including the one marked non-taxable today');
});
