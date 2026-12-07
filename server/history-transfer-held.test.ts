// Held Draw carryover ("Carry with billing held"): a history that leaves the contract and funding
// basis unsettled is carried with every submitted gross row kept whole, each change-order cent the source billed inside
// line rows consumed exactly once, closed lines finished with no Contingency credit, archived figures kept as sourced
// history only, unknown tax and approval details left unknown, and the saved draft kept exactly with its over-limit
// amounts held and `transfer.carriedDraftId` persisted explicitly (exact source working draft ID or `null` if absent).
// Nothing can issue, sign, fund, move balances, or run owner-item adjustments on the held job, while a held history
// with no carried draft supports full scratch draft creation/edit/restart/delete. Synthetic jobs "Pine" (held) and
// "Cedar" (ordinary) only.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { cedarEstimateImport, cedarHistory, cedarJobId, files, pineEstimateImport, pineHeldHistory, pineJobId } from '../checks/history-transfer-fixture.ts';
import { drawHelperRows, isHeldCarriedDraft } from '../src/draws/engine.ts';
import { drawSheetRows, drawSheetView } from '../src/draws/draws-sheet.ts';
import type { Actor } from '../src/draws/model.ts';
import { drawColumnAmounts, sheetDraws } from '../src/draws/sheet-figures.ts';
import { jobMoney } from '../src/ui/job-facts.ts';
import { billingStoreFor } from './billing-store.ts';
import { catchUpDrawInvoices } from './draw-invoices.ts';
import { drawsStoreFor } from './draws-store.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';

const agent: Actor = { kind: 'agent', label: 'Synthetic transfer agent' };
const now = '2026-12-07T12:00:00.000Z';
const today = '2026-12-07';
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

/** One job's operations in a store. */
function jobIn(store: JobStore, jobId: string) {
  const run = (name: string, input: Row) => runOperation(store, name, input, agent, () => now, () => today, true);
  const call = (name: string, input: Row = {}) => run(name, { jobId, ...input });
  const record = () => drawsStoreFor(store).read(jobId)!;
  const write = (name: string, input: Row = {}) => call(name, { baseRevision: record().revision, requestId: `${name}-${record().revision}`, ...input });
  return { store, run, call, record, write };
}

/** A disposable store with the synthetic job's estimate and the given originals kept. */
function prepare(store: JobStore, jobId: string, estimate: Row, kept: readonly (keyof typeof files)[]) {
  const s = jobIn(store, jobId);
  const revision = ok(s.run('estimate.import', estimate)).revision as number;
  for (const name of kept) {
    const file = files[name]!;
    ok(s.call('draws.keep_history_original', { sha256: file.document.sha256, byteLength: file.document.byteLength, documentBase64: file.bytes.toString('base64') }));
  }
  const check = (history: Row) => s.call('draws.check_history', { expectedEstimateRevision: revision, history });
  const importIt = (requestId: string, history: Row) =>
    s.call('draws.import_history', { requestId, expectedEstimateRevision: revision, reviewedDigest: ok(check(history)).historyDigest, history });
  return { ...s, revision, check, importIt };
}

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-held-transfer-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  return { directory, store, pine: prepare(store, pineJobId, pineEstimateImport(), ['d2']) };
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

test('the held carryover keeps every submitted gross row, consumes each change-order cent once, and persists carriedDraftId explicitly', (t) => {
  const { directory, pine } = setup(t);
  const expected = ok(pine.check(pineHeldHistory())).expected;

  // Conservation: what was billed, what is approved and what is left agree to the cent, with no draft counted as billing.
  const billed = sum(expected.draws.map((draw: Row) => draw.totalCents));
  assert.equal(billed, 839000);
  assert.equal(sum(expected.lines.map((line: Row) => line.billedCents)) + sum(expected.changeOrders.map((order: Row) => order.billedCents)), billed, 'each billed cent sits on one row');
  const basis = sum(expected.lines.map((line: Row) => line.approvedCents)) + sum(expected.changeOrders.map((order: Row) => order.amountCents));
  assert.equal(basis, 839000);
  assert.deepEqual([...expected.lines, ...expected.changeOrders].map((row: Row) => row.leftCents + row.draftCents),
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 'the approved basis less the issued billing leaves nothing to bill');
  assert.deepEqual(expected.lines.map((line: Row) => line.draftCents), [0, 0, 0, 1000, 2000, 3000, 4000, 5000], 'the held draft is not billing');
  assert.deepEqual(expected.changeOrders.map((order: Row) => [order.number, order.amountCents, order.billedCents, order.billedWithinLinesCents, order.leftCents]),
    [[1, 15000, 0, 15000, 0], [2, 24000, 0, 24000, 0]], 'both orders are consumed by the line rows that billed them, so neither can bill again');
  assert.deepEqual(expected.lines.filter((line: Row) => line.changeOrderCents).map((line: Row) => [line.lineId, line.billedCents, line.changeOrderCents]),
    [['p1', 115000, 15000], ['p2', 109000, 9000], ['p3', 115000, 15000]]);
  assert.deepEqual(expected.changeOrderUses.map((use: Row) => [use.changeOrderId, use.drawId, use.lineId, use.cents, use.basis]), [
    ['co-early', 'pine-draw-2', 'p1', 15000, 'row_link'],
    ['co-gen-7f3a', 'pine-draw-3', 'p2', 9000, 'ledger_coverage'],
    ['co-gen-7f3a', 'pine-draw-3', 'p3', 15000, 'ledger_coverage'],
  ], 'the source basis of each link is kept as given');

  // Unknown historical facts stay unknown; nothing is borrowed from today's estimate.
  assert.deepEqual(expected.draws.map((draw: Row) => [draw.taxSplit, draw.taxRateBps, draw.rebuildTaxCents]), [['unavailable', null, null], ['unavailable', null, null], ['unavailable', null, null]]);
  assert.deepEqual(expected.changeOrders.map((order: Row) => [order.taxable, order.approval]), [
    [null, { method: 'verbal', recordedBy: 'Synthetic office recorder A', signature: null, evidence: 'Synthetic order register A' }],
    [null, { method: 'verbal', recordedBy: 'Synthetic office recorder B', signature: null, evidence: 'Synthetic order register B' }],
  ]);

  // Closures and archived figures: sourced history only, never a pool, a credit or a balance.
  assert.deepEqual(expected.closedLines.map((closed: Row) => closed.lineId), ['p1', 'p2', 'p4', 'p5', 'p6', 'p7']);
  assert.deepEqual(expected.lines.filter((line: Row) => line.closed).map((line: Row) => line.lineId), ['p1', 'p2', 'p4', 'p5', 'p6', 'p7']);
  assert.deepEqual(expected.contingency, { fundedCents: null, issuedCents: 0, draftCents: 0, leftCents: null }, 'no active Contingency balance');
  assert.deepEqual(expected.archivedFigures, pineHeldHistory().archivedFigures, 'archived figures are kept exactly, statuses included');

  // The saved draft: kept exactly, its five over-limit amounts held, and the job held.
  assert.deepEqual(expected.draft.heldRows, [
    { lineId: 'p4', savedCents: 1000, maxCurrentCents: 0 }, { lineId: 'p5', savedCents: 2000, maxCurrentCents: 0 },
    { lineId: 'p6', savedCents: 3000, maxCurrentCents: 0 }, { lineId: 'p7', savedCents: 4000, maxCurrentCents: 0 },
    { lineId: 'p8', savedCents: 5000, maxCurrentCents: 0 },
  ]);
  assert.deepEqual(expected.draft.blockers, ['carried_billing_held', 'contract_not_signed', 'line_ceiling_exceeded']);
  assert.deepEqual(expected.billingHold, { reason: 'contract_and_funding_basis_pending', because: [
    'original_unavailable', 'tax_split_unstated', 'tax_rate_unstated', 'tax_choice_unstated', 'change_order_billed_within_lines',
    'approval_from_source_register', 'archived_figures', 'closed_lines', 'held_draft_amounts'] });

  ok(pine.importIt('pine-1', pineHeldHistory()));
  const { book } = pine.record();
  const issued = book.draws.filter((draw) => draw.status === 'issued');
  assert.deepEqual(issued.map((draw) => draw.entries.filter((entry) => entry.currentCents).map((entry) => `${entry.lineId}:${entry.currentCents}`).join(' ')),
    ['p1:60000 p2:50000 p3:40000 p4:100000 p5:100000', 'p1:55000 p6:100000 p7:100000', 'p2:59000 p3:75000 p8:100000'], 'submitted rows stay whole');
  assert.deepEqual(issued.map((draw) => draw.issue!.snapshot.totals.customerChargeCents), [350000, 255000, 234000]);
  assert.ok(issued.every((draw) => draw.issue!.snapshot.taxRateBps === null && draw.issue!.snapshot.groups.every((group) => group.lines.every((line) => line.taxable === null))),
    'carried snapshots keep no present-day rate or tax choice');
  assert.equal(book.taxRateBps, 825, 'new Draws keep the estimate rate');
  assert.deepEqual(issued.map((draw) => (draw.issue!.original as Row).unavailable ?? (draw.issue!.original as Row).sha256), [true, files.d2!.document.sha256, true]);
  assert.match((issued[0]!.issue!.original as Row).evidence, /unsent captures/);
  assert.equal(book.lineFinishMovements, undefined, 'no release is recorded for a closure');
  assert.deepEqual(book.changeOrders!.map((order) => [order.taxable, order.document, order.approval!.approvedBy]), [
    [undefined, null, 'Synthetic verbal approver A'], [undefined, null, 'Synthetic verbal approver B']]);
  assert.deepEqual(book.transfer!.billingHold, { reason: 'contract_and_funding_basis_pending', at: now });
  assert.equal(book.transfer!.carriedDraftId, 'pine-draw-4', 'exact carried working draft ID is persisted');
  assert.equal(book.acceptedPackets, undefined, 'carried transfer creates no operative accepted packet');
  const draft = book.draws.find((draw) => draw.drawId === 'pine-draw-4')!;
  assert.deepEqual([draft.status, draft.issue, draft.entries.filter((entry) => entry.currentCents).map((entry) => entry.currentCents)], ['draft', null, [1000, 2000, 3000, 4000, 5000]]);
  assert.equal(readdirSync(directory).includes('billing.json'), false, 'no invoice');

  // Verify raw draws.json persists carriedDraftId explicitly and original working estimate stays revision 1 untouched.
  const rawDraws = JSON.parse(readFileSync(join(directory, 'draws.json'), 'utf8')) as Row;
  assert.equal(rawDraws.jobs[pineJobId].book.transfer.carriedDraftId, 'pine-draw-4');
  const estimateRead = ok(pine.call('estimate.read'));
  assert.equal(estimateRead.revision, 1, 'original working estimate revision preserved');
  assert.equal((estimateRead.rows as Row[]).filter((row) => row.kind === 'line').length, 8);
  assert.equal(estimateRead.amounts.costCents, 560000);
});

test('carried change orders and lines cannot bill the consumed cents again', (t) => {
  const { pine } = setup(t);
  ok(pine.importIt('pine-1', pineHeldHistory()));
  refused(pine.write('draws.set_line_amount', { drawId: 'pine-draw-4', lineId: 'co-gen-7f3a', currentCents: 1 }), 'line_ceiling_exceeded');
  refused(pine.write('draws.set_line_amount', { drawId: 'pine-draw-4', lineId: 'co-early', currentCents: 1 }), 'line_ceiling_exceeded');
  refused(pine.write('draws.set_line_amount', { drawId: 'pine-draw-4', lineId: 'p3', currentCents: 1 }), 'line_ceiling_exceeded');
  refused(pine.write('draws.set_line_amount', { drawId: 'pine-draw-4', lineId: 'p8', currentCents: 5001 }), 'carried_billing_held');
  refused(pine.write('draws.set_line_amount', { drawId: 'pine-draw-4', lineId: 'p4', currentCents: 1001 }), 'carried_billing_held');
  refused(pine.write('draws.void_change_order', { changeOrderId: 'co-gen-7f3a', reason: 'Synthetic' }), 'change_order_billed');
  refused(pine.write('draws.set_line_amount', { drawId: 'pine-draw-4', lineId: 'p8', currentCents: 4000 }), 'carried_billing_held');
  refused(pine.write('draws.set_line_amount', { drawId: 'pine-draw-4', lineId: 'p8', currentCents: 0 }), 'carried_billing_held');
  assert.equal(pine.record().book.draws.find((draw) => draw.drawId === 'pine-draw-4')!.entries.find((entry) => entry.lineId === 'p8')!.currentCents, 5000, 'a held over-limit amount cannot be overwritten or cleared while billing is held');
});

test('unproven or inconsistent carried facts are refused by name and write nothing', (t) => {
  const { directory, pine } = setup(t);
  const cases: [string, (history: Row) => void, string, Row?][] = [
    ['matching totals given as the basis', (h) => { h.changeOrders[1].billedOnLines.basis = 'totals_match'; }, 'history_change_order', { reason: 'attribution_basis' }],
    ['an order billed in line rows with no allocation', (h) => { delete h.changeOrders[1].billedOnLines; }, 'history_over_approved', { reason: 'over_approved_then' }],
    ['an allocation 1 cent short of the overage', (h) => { h.changeOrders[1].billedOnLines.rows[1].cents = 14999; }, 'history_over_approved', { reason: 'over_approved_then' }],
    ['1 cent allocated to a line with no overage', (h) => { h.changeOrders[1].amountCents = 24001; h.changeOrders[1].billedOnLines.rows.push({ drawId: 'pine-draw-3', lineId: 'p8', cents: 1 }); }, 'history_change_order', { reason: 'attribution_not_overage' }],
    ['an allocation past the submitted row', (h) => { h.changeOrders[0].billedOnLines.rows[0].cents = 55001; }, 'history_change_order', { reason: 'attributed_beyond_row' }],
    ['an allocation past the order', (h) => { h.changeOrders[0].amountCents = 14999; }, 'history_change_order', { reason: 'attributed_beyond_order' }],
    ['an allocation on a Draw before the approval', (h) => { h.draws[2].changeOrderIdsThen = ['co-early']; }, 'history_change_order', { reason: 'billed_before_approval' }],
    ['an allocation on a Draw not carried', (h) => { h.changeOrders[0].billedOnLines.rows[0].drawId = 'pine-draw-9'; }, 'history_change_order', { reason: 'billed_on_unknown_draw' }],
    ['an allocation with no source reference', (h) => { delete h.changeOrders[0].billedOnLines.sourceRef; }, 'invalid_input'],
    ['a signature claimed for a verbal approval', (h) => { h.changeOrders[0].approval.signature = 'on file'; }, 'history_change_order', { reason: 'signature_not_carried' }],
    ['a verbal approval with no recorder', (h) => { delete h.changeOrders[0].approval.recordedBy; }, 'invalid_input'],
    ['a closure with no evidence', (h) => { delete h.lines[0].closed.evidence; }, 'invalid_input'],
    ['an archived figure in part cents', (h) => { h.archivedFigures[3].cents = -6000.5; }, 'money_not_whole_cents'],
    ['an archived figure with no status', (h) => { delete h.archivedFigures[0].status; }, 'invalid_input'],
    ['a stated split with no rate', (h) => { h.draws[0].subtotalCents = 323326; h.draws[0].taxCents = 26674; }, 'invalid_input'],
    ['a stated rate other than the estimate', (h) => { h.taxRateBps = 900; }, 'history_unsupported', { reason: 'tax_rate_differs_from_estimate' }],
    ['issued billing past every limit', (h) => { h.draws[2].entries[2].currentCents += 1; h.draws[2].customerChargeCents += 1; }, 'history_over_approved'],
  ];
  const before = storeBytes(directory);
  for (const [index, [name, change, code, details]] of cases.entries()) {
    const history = pineHeldHistory();
    change(history);
    const error = refused(pine.check(history), code)!;
    for (const [key, value] of Object.entries(details ?? {})) assert.deepEqual(error.details![key], value, `${name}: ${key}`);
    const imported = pine.call('draws.import_history', { requestId: `bad-${index}`, expectedEstimateRevision: pine.revision, reviewedDigest: 'b'.repeat(64), history });
    assert.equal(imported.ok, false, name);
    assert.deepEqual(storeBytes(directory), before, `${name} writes nothing`);
  }
});

test('replay writes nothing; a changed body under the same request and a second transfer are refused', (t) => {
  const { directory, pine } = setup(t);
  const first = ok(pine.importIt('pine-1', pineHeldHistory()));
  const bytes = storeBytes(directory);
  const replay = ok(pine.call('draws.import_history', { requestId: 'pine-1', expectedEstimateRevision: pine.revision, reviewedDigest: first.data.historyDigest, history: pineHeldHistory() }));
  assert.equal(replay.replayed, true);
  assert.deepEqual(storeBytes(directory), bytes);
  const changed = pineHeldHistory();
  changed.changeOrders[1].billedOnLines.basis = 'row_link';
  refused(pine.call('draws.import_history', { requestId: 'pine-1', expectedEstimateRevision: pine.revision, reviewedDigest: first.data.historyDigest, history: changed }), 'request_id_reused');
  refused(pine.call('draws.import_history', { requestId: 'pine-2', expectedEstimateRevision: pine.revision, reviewedDigest: first.data.historyDigest, history: pineHeldHistory() }), 'book_exists');
  assert.deepEqual(storeBytes(directory), bytes);
});

test('backup and a fresh store reopen the held book, explicit carriedDraftId, and held Draw 4 exactly', (t) => {
  const { pine } = setup(t);
  ok(pine.importIt('pine-1', pineHeldHistory()));
  const before = pine.record();
  assert.equal(before.book.transfer?.carriedDraftId, 'pine-draw-4');
  const gate = ok(pine.call('draws.get_draw', { drawId: 'pine-draw-4' })).data;
  assert.deepEqual(gate.blockers, ['carried_billing_held', 'contract_not_signed', 'line_ceiling_exceeded']);

  const manifest = ok(pine.run('backup.export', {}));
  const restored = mkdtempSync(join(tmpdir(), 'projects-held-restored-'));
  t.after(() => rmSync(restored, { recursive: true, force: true }));
  for (const entry of manifest.entries as Row[]) {
    const { bytesBase64 } = ok(pine.run('backup.read_entry', { path: entry.path, sha256: entry.sha256 }));
    mkdirSync(dirname(join(restored, entry.path)), { recursive: true });
    writeFileSync(join(restored, entry.path), Buffer.from(bytesBase64, 'base64'));
  }
  assert.ok((manifest.entries as Row[]).some((entry) => entry.path === `bill-documents/${pineJobId}/${files.d2!.document.sha256}`), 'the one kept original is backed up');
  const r = jobIn(createJobStore(restored), pineJobId);
  assert.deepEqual(r.record().book, before.book, 'the held book, its uses, closures, archived figures, carriedDraftId and draft reopen exactly');
  assert.equal(r.record().book.transfer?.carriedDraftId, 'pine-draw-4');
  assert.equal(r.record().revision, before.revision);
  assert.deepEqual(ok(r.call('draws.get_draw', { drawId: 'pine-draw-4' })).data, gate, 'Draw 4 reopens held, with the same amounts and gates');
  refused(r.write('draws.issue_draw', { drawId: 'pine-draw-4', issueDate: today }), 'carried_billing_held');
  assert.deepEqual(Buffer.from(ok(r.call('draws.read_history_original', { drawId: 'pine-draw-2' })).data.bytesBase64, 'base64'), files.d2!.bytes);
});

test('held import with draft: null persists carriedDraftId: null, catches the no-ID regression, and supports full scratch create/edit/restart/receipt/delete plus backup/restore', (t) => {
  const { directory, store, pine } = setup(t);
  const cedar = prepare(store, cedarJobId, cedarEstimateImport(), Object.keys(files) as (keyof typeof files)[]);

  // Pine held history with NO carried working draft (`draft: null`), and open line `p8` with 20000 unbilled room.
  const noDraftHistory = pineHeldHistory();
  noDraftHistory.draft = null;
  noDraftHistory.draws[2].entries = noDraftHistory.draws[2].entries.map((entry: Row) => entry.lineId === 'p8' ? { ...entry, currentCents: 80000 } : entry);
  noDraftHistory.draws[2].customerChargeCents -= 20000;

  const preview = ok(pine.check(noDraftHistory)).expected;
  assert.equal(preview.draft, null);
  assert.equal(preview.billingHold.reason, 'contract_and_funding_basis_pending');
  assert.equal(preview.billingHold.because.includes('held_draft_amounts'), false);

  const importReceipt = ok(pine.importIt('pine-no-draft-1', noDraftHistory));
  assert.equal(importReceipt.replayed, false);
  assert.equal(importReceipt.revision, 1);

  // Raw persisted draws.json and draws.get_book explicitly hold `carriedDraftId: null` (never omitted).
  const raw = JSON.parse(readFileSync(join(directory, 'draws.json'), 'utf8')) as Row;
  assert.equal(Object.hasOwn(raw.jobs[pineJobId].book.transfer, 'carriedDraftId'), true);
  assert.equal(raw.jobs[pineJobId].book.transfer.carriedDraftId, null);
  assert.equal(ok(pine.call('draws.get_book')).data.book.transfer.carriedDraftId, null);

  // Create a new scratch draft, edit amount and note, verify receipts and idempotent replay.
  const createReceipt = ok(pine.call('draws.create_draft', { baseRevision: 1, requestId: 'scratch-create-1', drawId: 'pine-scratch-1' }));
  assert.equal(createReceipt.revision, 2);
  assert.equal(createReceipt.replayed, false);
  assert.equal(ok(pine.call('draws.create_draft', { baseRevision: 1, requestId: 'scratch-create-1', drawId: 'pine-scratch-1' })).replayed, true);
  assert.equal(isHeldCarriedDraft(pine.record().book, 'pine-scratch-1'), false, 'no-ID regression catcher: null carriedDraftId never treats scratch as carried');

  const editReceipt = ok(pine.call('draws.set_line_amount', { baseRevision: 2, requestId: 'scratch-amt-1', drawId: 'pine-scratch-1', lineId: 'p8', currentCents: 12000 }));
  assert.equal(editReceipt.revision, 3);
  const noteReceipt = ok(pine.call('draws.set_line_note', { baseRevision: 3, requestId: 'scratch-note-1', drawId: 'pine-scratch-1', lineId: 'p8', note: 'Synthetic scratch note' }));
  assert.equal(noteReceipt.revision, 4);

  // Backup and restore + fresh store restart preserve `carriedDraftId: null` and scratch draft exactly.
  const manifest = ok(pine.run('backup.export', {}));
  const restoredDir = mkdtempSync(join(tmpdir(), 'projects-held-nodraft-restored-'));
  t.after(() => rmSync(restoredDir, { recursive: true, force: true }));
  for (const entry of manifest.entries as Row[]) {
    const { bytesBase64 } = ok(pine.run('backup.read_entry', { path: entry.path, sha256: entry.sha256 }));
    mkdirSync(dirname(join(restoredDir, entry.path)), { recursive: true });
    writeFileSync(join(restoredDir, entry.path), Buffer.from(bytesBase64, 'base64'));
  }

  // Reopen the live directory from disk (simulated restart), verify state, edit again, and delete scratch draft.
  const restarted = jobIn(createJobStore(directory), pineJobId);
  assert.equal(restarted.record().book.transfer?.carriedDraftId, null);
  assert.equal(restarted.record().revision, 4);
  assert.equal(restarted.record().book.draws.find((d) => d.drawId === 'pine-scratch-1')?.entries.find((e) => e.lineId === 'p8')?.currentCents, 12000);
  ok(restarted.call('draws.set_line_amount', { baseRevision: 4, requestId: 'scratch-amt-2', drawId: 'pine-scratch-1', lineId: 'p8', currentCents: 6000 }));
  const delReceipt = ok(restarted.call('draws.remove_draft', { baseRevision: 5, requestId: 'scratch-del-1', drawId: 'pine-scratch-1' }));
  assert.equal(delReceipt.revision, 6);
  assert.equal(delReceipt.replayed, false);
  assert.equal(ok(restarted.call('draws.remove_draft', { baseRevision: 5, requestId: 'scratch-del-1', drawId: 'pine-scratch-1' })).replayed, true);
  assert.equal(restarted.record().book.draws.some((d) => d.drawId === 'pine-scratch-1'), false);
  assert.equal(restarted.record().book.transfer?.carriedDraftId, null);

  // Restored backup copy also keeps `carriedDraftId: null` and allows deleting the scratch draft.
  const restoredJob = jobIn(createJobStore(restoredDir), pineJobId);
  assert.equal(restoredJob.record().book.transfer?.carriedDraftId, null);
  ok(restoredJob.write('draws.remove_draft', { drawId: 'pine-scratch-1' }));
  assert.equal(restoredJob.record().book.draws.some((d) => d.drawId === 'pine-scratch-1'), false);

  // Ordinary unheld control (Cedar with draft: null) creates, edits, restarts, and deletes scratch identically.
  const cedarNoDraft = cedarHistory();
  cedarNoDraft.draft = null;
  ok(cedar.importIt('cedar-no-draft-1', cedarNoDraft));
  assert.equal(Object.hasOwn(cedar.record().book.transfer!, 'carriedDraftId'), false);
  ok(cedar.write('draws.create_draft', { drawId: 'cedar-scratch-1' }));
  ok(cedar.write('draws.set_line_amount', { drawId: 'cedar-scratch-1', lineId: 'roof', currentCents: 10000 }));
  const cedarRestarted = jobIn(createJobStore(directory), cedarJobId);
  ok(cedarRestarted.write('draws.remove_draft', { drawId: 'cedar-scratch-1' }));
  assert.equal(cedarRestarted.record().book.draws.some((d) => d.drawId === 'cedar-scratch-1'), false);
});

test('real synthetic held transfer cannot reach owner-item adjustment (initial, after unlock + re-accept attempt, and after restart) while ordinary accepted job retains it', (t) => {
  const { directory, store, pine } = setup(t);
  ok(pine.importIt('pine-owner-check', pineHeldHistory()));

  // 1. Real held import has no frozen accepted packet and advertises canAdjustOwnerItems: false / canSetOwnerItems: false.
  assert.equal(pine.record().book.acceptedPackets, undefined);
  const lockBefore = ok(pine.call('estimate.lock_status'));
  assert.equal(lockBefore.billingHeld, true);
  assert.equal(lockBefore.canAdjustOwnerItems, false);
  assert.equal(lockBefore.canSetOwnerItems, false);

  const beforeBytes = storeBytes(directory);
  const rev0 = pine.record().revision;
  const quoteMark = pine.call('draws.owner_item_quote', { lineId: 'p8', action: 'mark' });
  refused(quoteMark, 'carried_billing_held');
  assert.equal(httpStatus(quoteMark), 422);
  const quoteReturn = pine.call('draws.owner_item_quote', { lineId: 'p8', action: 'return' });
  refused(quoteReturn, 'carried_billing_held');
  const adjustAttempt = pine.call('draws.adjust_owner_item', {
    baseRevision: rev0, requestId: 'held-owner-adj-1', lineId: 'p8', action: 'mark',
    estimateRevision: 1, packetDigest: 'a'.repeat(64), signedCents: 839000, deltaCents: -100000,
  });
  refused(adjustAttempt, 'carried_billing_held');
  assert.equal(httpStatus(adjustAttempt), 422);
  refused(pine.call('estimate.set_owner_item', {
    baseRevision: 1, requestId: 'held-est-owner-1', lineId: 'p8', ownerSupplied: true,
  }), 'estimate_locked');
  assert.deepEqual(storeBytes(directory), beforeBytes, 'owner-item attempts on held transfer write nothing');

  // 2. Unlocking the held estimate and attempting re-acceptance cannot create a frozen accepted packet.
  ok(pine.write('estimate.unlock', { reason: 'Synthetic test unlock before owner-item check' }));
  const afterUnlockBytes = storeBytes(directory);
  refused(pine.call('estimate.accept', { requestId: 'reaccept-for-owner-item', pricing: 'fixed_price', contingencyCents: 0 }), 'carried_billing_held');
  refused(pine.call('draws.owner_item_quote', { lineId: 'p8', action: 'mark' }), 'carried_billing_held');
  refused(pine.call('draws.adjust_owner_item', {
    baseRevision: pine.record().revision, requestId: 'held-owner-adj-2', lineId: 'p8', action: 'mark',
    estimateRevision: 1, packetDigest: 'a'.repeat(64), signedCents: 839000, deltaCents: -100000,
  }), 'carried_billing_held');
  refused(pine.call('estimate.set_owner_item', {
    baseRevision: 1, requestId: 'held-est-owner-2', lineId: 'p8', ownerSupplied: true,
  }), 'estimate_locked');
  assert.deepEqual(storeBytes(directory), afterUnlockBytes, 're-accept and owner-item refusals after unlock write nothing');
  assert.equal(pine.record().book.acceptedPackets, undefined);

  // 3. After reopening from disk (restart), the hold, absent acceptedPackets, and carried draft amounts remain intact.
  const restarted = jobIn(createJobStore(directory), pineJobId);
  assert.equal(restarted.record().book.acceptedPackets, undefined);
  assert.equal(ok(restarted.call('estimate.lock_status')).canAdjustOwnerItems, false);
  const restartBytes = storeBytes(directory);
  refused(restarted.call('estimate.accept', { requestId: 'reaccept-after-restart', pricing: 'fixed_price', contingencyCents: 0 }), 'carried_billing_held');
  refused(restarted.call('draws.owner_item_quote', { lineId: 'p8', action: 'mark' }), 'carried_billing_held');
  refused(restarted.call('draws.adjust_owner_item', {
    baseRevision: restarted.record().revision, requestId: 'held-owner-adj-3', lineId: 'p8', action: 'mark',
    estimateRevision: 1, packetDigest: 'a'.repeat(64), signedCents: 839000, deltaCents: -100000,
  }), 'carried_billing_held');
  assert.deepEqual(storeBytes(directory), restartBytes, 'post-restart refusals write nothing');
  assert.deepEqual(
    restarted.record().book.draws.find((d) => d.drawId === 'pine-draw-4')!.entries.filter((e) => e.currentCents > 0).map((e) => [e.lineId, e.currentCents]),
    [['p4', 1000], ['p5', 2000], ['p6', 3000], ['p7', 4000], ['p8', 5000]],
    'carried working draft entries stay intact',
  );

  // 4. Ordinary accepted fixed-price job (normal estimate.accept, unheld) retains owner-item quote and mark/return.
  const ordinaryId = 'ordinary-owner-control';
  const ordinary = jobIn(store, ordinaryId);
  ok(ordinary.run('estimate.import', { ...cedarEstimateImport(), jobId: ordinaryId }));
  ok(ordinary.call('estimate.accept', { requestId: 'accept-ord-1', pricing: 'fixed_price', contingencyCents: 0 }));
  assert.equal(ok(ordinary.call('estimate.lock_status')).canAdjustOwnerItems, true);
  const quote = ok(ordinary.call('draws.owner_item_quote', { lineId: 'demo', action: 'mark' }));
  assert.equal(quote.deltaCents < 0, true);
  ok(ordinary.call('draws.adjust_owner_item', {
    baseRevision: quote.baseRevision, requestId: 'ord-owner-mark-1', lineId: 'demo', action: 'mark',
    estimateRevision: quote.estimateRevision, packetDigest: quote.packetDigest,
    signedCents: quote.signedCents, deltaCents: quote.deltaCents,
  }));
  assert.equal(ordinary.record().book.ownerItems?.some((item) => item.lineId === 'demo'), true);
  const returnQuote = ok(ordinary.call('draws.owner_item_quote', { lineId: 'demo', action: 'return' }));
  ok(ordinary.call('draws.adjust_owner_item', {
    baseRevision: returnQuote.baseRevision, requestId: 'ord-owner-return-1', lineId: 'demo', action: 'return',
    estimateRevision: returnQuote.estimateRevision, packetDigest: returnQuote.packetDigest,
    signedCents: returnQuote.signedCents, deltaCents: returnQuote.deltaCents,
  }));
  assert.equal(ordinary.record().book.lines.some((line) => line.lineId === 'demo'), true);
});

test('no issue or recovery path bills the held job, and an unrelated job bills as before', (t) => {
  const { store, pine } = setup(t);
  const cedar = prepare(store, cedarJobId, cedarEstimateImport(), Object.keys(files) as (keyof typeof files)[]);
  ok(cedar.importIt('cedar-1', cedarHistory()));
  ok(pine.importIt('pine-1', pineHeldHistory()));
  assert.equal(cedar.record().book.transfer!.billingHold, undefined, 'a complete history is not held');

  // Draw issue, contract signing (including sign-and-attach), contract paper, draft PDF and funding: all held with zero writes.
  const pineBefore = storeBytes(store.directory);
  const held = refused(pine.write('draws.issue_draw', { drawId: 'pine-draw-4', issueDate: today }), 'carried_billing_held')!;
  assert.deepEqual(held.details!.blockers, ['carried_billing_held', 'contract_not_signed', 'line_ceiling_exceeded']);
  refused(pine.write('contract.record_signed', { signedBy: 'Synthetic Pine Customer', signedOn: '2026-12-01' }), 'carried_billing_held');
  refused(pine.write('contract.record_signed', {
    signedBy: 'Synthetic Pine Customer', signedOn: '2026-12-01',
    document: { fileName: 'synthetic-pine-signed.pdf', mediaType: 'application/pdf' },
    documentBase64: Buffer.from('%PDF-1.4\n% Synthetic Pine signed contract attempt\n%%EOF\n').toString('base64'),
  }), 'carried_billing_held');
  refused(pine.write('contract.attach_signed_copy', {
    document: { fileName: 'synthetic-pine-copy.pdf', mediaType: 'application/pdf' },
    documentBase64: Buffer.from('%PDF-1.4\n% Synthetic Pine copy attempt\n%%EOF\n').toString('base64'),
  }), 'carried_billing_held');
  refused(pine.write('contract.keep_paper', { estimateRevision: 1, packetDigest: 'a'.repeat(64) }), 'carried_billing_held');
  refused(pine.call('paper.contract', {}), 'carried_billing_held');
  refused(pine.call('paper.contract', { preview: true }), 'carried_billing_held');
  refused(pine.call('paper.draw', { drawId: 'pine-draw-4' }), 'carried_billing_held');
  refused(pine.write('draws.fund_contingency', { fundedCents: 40000 }), 'carried_billing_held');
  refused(pine.call('estimate.accept', { requestId: 'reaccept-held', contingencyCents: 40000 }), 'carried_billing_held');
  assert.deepEqual(storeBytes(store.directory), pineBefore, 'held refusals write no records, files or bytes');

  // Contract, lock and preview readbacks visibly distinguish the historic held estimate lock from active contract signing.
  const contractRead = ok(pine.call('contract.read')).data;
  assert.equal(contractRead.status, 'not_signed');
  assert.equal(contractRead.billingHeld, true);
  assert.deepEqual(contractRead.billingHold, { reason: 'contract_and_funding_basis_pending', at: now });
  assert.deepEqual(contractRead.signings, []);
  const lockRead = ok(pine.call('estimate.lock_status'));
  assert.equal(lockRead.locked, true);
  assert.equal(lockRead.billingHeld, true);
  assert.deepEqual(lockRead.billingHold, { reason: 'contract_and_funding_basis_pending', at: now });
  const previewRead = ok(pine.call('preview.read'));
  assert.equal(previewRead.accepted, true);
  assert.equal(previewRead.billingHeld, true);
  assert.deepEqual(previewRead.billingHold, { reason: 'contract_and_funding_basis_pending', at: now });
  assert.equal(previewRead.signed, 'not_signed');

  // The billing hold cannot be escaped by unlocking and re-accepting.
  ok(pine.write('estimate.unlock', { reason: 'Synthetic test unlock on held job' }));
  const afterUnlock = storeBytes(store.directory);
  refused(pine.call('estimate.accept', { requestId: 'escape-reaccept', contingencyCents: 40000 }), 'carried_billing_held');
  refused(pine.write('draws.fund_contingency', { fundedCents: 40000 }), 'carried_billing_held');
  refused(pine.write('contract.record_signed', { signedBy: 'Synthetic Pine Customer', signedOn: '2026-12-01' }), 'carried_billing_held');
  refused(pine.write('draws.issue_draw', { drawId: 'pine-draw-4', issueDate: today }), 'carried_billing_held');
  assert.deepEqual(storeBytes(store.directory), afterUnlock, 'unlocked held job still refuses re-accept, funding, signing and issue');

  // The unrelated, complete job signs and issues its Draw 4 as before, with one invoice.
  const cedarContractRead = ok(cedar.call('contract.read')).data;
  assert.equal('billingHeld' in cedarContractRead, false);
  ok(cedar.write('contract.record_signed', { signedBy: 'Synthetic Cedar Customer', signedOn: '2026-12-01' }));
  const cedarIssued = ok(cedar.write('draws.issue_draw', { drawId: 'draw-4', issueDate: today }));
  assert.equal(cedar.record().book.draws.find((draw) => draw.drawId === 'draw-4')!.issue!.drawNumber, 4);

  // Standalone invoices: refused for the held job, issued for the unrelated one.
  const run = (name: string, input: Row) => runOperation(store, name, input, agent, () => now, () => today, true);
  ok(run('billing.update_settings', { baseRevision: (billingStoreFor(store).read().settings as Row).revision, requestId: 'seller',
    business: { name: 'Synthetic Builder Co', address: '1 Example Way', phone: '555-0100', email: 'test@example.invalid', website: '', signerName: 'Avery Example', signerTitle: 'Owner' } }));
  ok(run('billing.create_customer', { requestId: 'buyer', customerId: 'buyer', name: 'Synthetic buyer', billingAddress: '10 Oak St' }));
  const standalone = (invoiceId: string, jobId: string) => {
    ok(run('billing.create_invoice', { requestId: `draft-${invoiceId}`, invoiceId, customerId: 'buyer', jobId }));
    ok(run('billing.put_invoice_line', { requestId: `line-${invoiceId}`, invoiceId, baseRevision: 1, line: { lineId: 'ln-1', description: 'Synthetic work', amountCents: 10_000 } }));
    ok(run('billing.update_invoice', { requestId: `rate-${invoiceId}`, invoiceId, baseRevision: 2, changes: { taxRateBps: 825 } }));
    return run('billing.issue_invoice', { invoiceId, baseRevision: 3, requestId: `issue-${invoiceId}`, issueDate: today });
  };
  const pineInvoice = refused(standalone('pine-standalone', pineJobId), 'carried_billing_held')!;
  assert.deepEqual(pineInvoice.details, { jobId: pineJobId });
  ok(standalone('cedar-standalone', cedarJobId));

  // Recovery paths: no invoice is caught up, finished, reopened or reprinted from carried rows.
  const caughtUp = catchUpDrawInvoices(billingStoreFor(store), drawsStoreFor(store), now);
  assert.deepEqual(caughtUp.failed, []);
  refused(pine.call('draws.finish_invoice', { drawId: 'pine-draw-3', invoiceId: 'inv-synthetic-missing' }), 'carried_billing_held');
  refused(pine.write('draws.reopen_draw', { drawId: 'pine-draw-3' }), 'invoice_not_void');
  refused(pine.call('draws.reprint_packet', { drawId: 'pine-draw-1' }), 'draw_transferred_original');
  refused(pine.call('paper.draw', { drawId: 'pine-draw-2' }), 'paper_not_kept');
  const invoices = Object.values(billingStoreFor(store).read().invoices) as Row[];
  assert.deepEqual(invoices.filter((invoice) => invoice.status === 'issued').map((invoice) => invoice.invoiceId).sort(),
    [cedarIssued.invoice.invoiceId, 'cedar-standalone'].sort(), 'only the unrelated job is invoiced');
  assert.equal(invoices.some((invoice) => invoice.status === 'issued' && (invoice.draft?.jobId ?? invoice.jobId) === pineJobId), false);

  // Existing record reads keep working on both jobs.
  assert.equal(ok(pine.call('draws.get_book')).data.book.draws.length, 4);
  assert.equal(ok(cedar.call('draws.get_book')).data.book.draws.filter((draw: Row) => draw.status === 'issued').length, 4);
});

test('the held draft shows profit Not calculated where carried gross hides unknown tax, and keeps every gross figure', (t) => {
  const { pine } = setup(t);
  ok(pine.importIt('pine-1', pineHeldHistory()));
  const before = ok(pine.call('draws.get_draw', { drawId: 'pine-draw-4' })).data;
  ok(pine.write('draws.set_manual_cost', { lineId: 'p8', manualCostCents: 60000 }));
  ok(pine.write('draws.set_cost_override', { lineId: 'p8', overrideCostCents: 65000 }));
  ok(pine.write('draws.set_manual_cost', { lineId: 'p3', manualCostCents: 50000 }));
  const after = ok(pine.call('draws.get_draw', { drawId: 'pine-draw-4' })).data;
  const row = (lineId: string) => (after.helperRows as Row[]).find((item) => item.lineId === lineId)!;

  // p8 was billed 100000 gross on carried Draw 3, which states no split, rate or tax choice.
  const p8 = row('p8');
  assert.deepEqual([p8.priorBilledCents, p8.actualDrawCents, p8.toDateCents, p8.recordedCostCents, p8.overrideCostCents], [100000, 5000, 105000, 60000, 65000]);
  assert.deepEqual([p8.profitToDateCents, p8.basisProfitToDateCents, p8.status], [null, null, { tone: 'gray', label: 'Not calculated' }]);
  const p3 = row('p3');
  assert.deepEqual([p3.priorBilledCents, p3.toDateCents, p3.profitToDateCents, p3.status.label], [115000, 115000, null, 'Not calculated']);

  // Recording cost changes no gross, balance, total or gate, and the hold stays.
  assert.deepEqual([after.totals, after.blockers, after.contingency, after.wholeJob], [before.totals, before.blockers, before.contingency, before.wholeJob]);
  assert.deepEqual((after.helperRows as Row[]).map((item) => [item.lineId, item.priorBilledCents, item.toDateCents, item.ceilingCents]),
    (before.helperRows as Row[]).map((item) => [item.lineId, item.priorBilledCents, item.toDateCents, item.ceilingCents]));
  refused(pine.write('draws.issue_draw', { drawId: 'pine-draw-4', issueDate: today }), 'carried_billing_held');
});

test('a held job reads its archived figures as history, billed to date as submitted, and no contract total or balance', (t) => {
  const { store, pine } = setup(t);
  const cedar = prepare(store, cedarJobId, cedarEstimateImport(), Object.keys(files) as (keyof typeof files)[]);
  const history = pineHeldHistory();
  history.draws[1].entries.find((entry: Row) => entry.lineId === 'p6').currentCents = 60000; // closed p6 keeps 40000 unbilled
  history.draws[1].customerChargeCents -= 40000;
  const expected = ok(pine.check(history)).expected;
  ok(pine.importIt('pine-1', history));
  const ordinaryExpected = ok(cedar.check(cedarHistory())).expected;
  ok(cedar.importIt('cedar-1', cedarHistory()));
  const figures = history.archivedFigures as Row[];
  const standing = (status: string) => figures.filter((figure) => figure.status === status);
  const held = {
    billingHold: { reason: 'contract_and_funding_basis_pending', at: now },
    billedToDateCents: 799000,
    archived: standing('recorded'), approved: standing('approved'), pending: standing('pending'),
    closedLineIds: ['p1', 'p2', 'p4', 'p5', 'p6', 'p7'],
    computedLimits: 'Line limits, left amounts and the Contingency balance on a held job are computed from the carried rows only to keep the saved draft within them. They are not a contract total, a balance or money available to bill.',
  };
  assert.deepEqual([held.archived.length, held.approved.map((figure) => figure.cents), held.pending.map((figure) => figure.cents)], [3, [-39000], [12000, -3000]],
    'the approved deficit and the pending projections stay apart and are never summed');
  assert.deepEqual(expected.heldHistory, held, 'the transfer summary reads the same');

  const book = ok(pine.call('draws.get_book')).data;
  assert.deepEqual(book.summary, { contractCents: null, billedCents: 799000, leftCents: null, billingHeld: true });
  assert.deepEqual(book.heldHistory, held);
  const draw = ok(pine.call('draws.get_draw', { drawId: 'pine-draw-4' })).data;
  assert.deepEqual(draw.wholeJob, { approvedCents: null, finalCents: null, differenceCents: null, leftCents: null });
  assert.deepEqual(draw.heldHistory, held);
  // Gross and closed-line state stay exact underneath.
  const p6 = (draw.helperRows as Row[]).find((row) => row.lineId === 'p6')!;
  assert.deepEqual([p6.priorBilledCents, p6.actualDrawCents, p6.done, p6.unusedAllowanceCents], [60000, 3000, true, 37000]);

  // The sheet's Left to bill leaves out a closed line of a held job; the Closed view still lists it.
  // Derived Approved, Left, Final and Difference subtotals are suppressed on Lines total, Change orders total and Total,
  // whole job (including this positive-Left variant where closed p6 keeps 37000 unbilled), while per-Draw billed and
  // draft amounts stay exact.
  const record = pine.record().book;
  const rows = drawHelperRows(record, 'pine-draw-4');
  const columns = drawColumnAmounts(record, sheetDraws(record));
  const sheet = drawSheetRows(record, rows, sheetDraws(record), columns, true);
  const totalRows = Object.fromEntries(sheet.filter((row) => row.kind === 'total').map((row) => [row.key, row.totals]));
  for (const key of ['total', 'change-orders-total', 'whole-job'] as const) {
    assert.deepEqual(
      [totalRows[key]!.approvedCents, totalRows[key]!.leftCents, totalRows[key]!.finalCents, totalRows[key]!.differenceCents],
      [null, null, null, null],
      `${key} suppresses operative Approved/Left/Final/Difference subtotals on a held-by-basis sheet`,
    );
  }
  assert.deepEqual(totalRows.total!.amounts, { 'pine-draw-1': 350000, 'pine-draw-2': 215000, 'pine-draw-3': 234000, 'pine-draw-4': 15000 });
  assert.deepEqual(totalRows['change-orders-total']!.amounts, { 'pine-draw-1': 0, 'pine-draw-2': 0, 'pine-draw-3': 0, 'pine-draw-4': 0 });
  assert.deepEqual(totalRows['whole-job']!.amounts, { 'pine-draw-1': 350000, 'pine-draw-2': 215000, 'pine-draw-3': 234000, 'pine-draw-4': 15000 });
  const lines = (show: 'Left to bill' | 'Closed') => drawSheetView(sheet, record, 'pine-draw-4', columns, '', show).sheet
    .filter((row) => row.kind === 'line').map((row) => row.key);
  assert.deepEqual(lines('Left to bill'), []);
  assert.ok(lines('Closed').includes('line:p6'));
  const facts = jobMoney({ jobId: pineJobId } as never, { kind: 'accepted', state: { book: record } } as never, 'contract' as never);
  assert.deepEqual(facts, { kind: 'contract', summary: { contractCents: null, billedCents: 799000, leftCents: null, billingHeld: true } });

  // An ordinary job reads exactly as before: no held figures, a contract total and a balance, and numeric sheet subtotals.
  const ordinaryBook = cedar.record().book;
  const ordinaryColumns = drawColumnAmounts(ordinaryBook, sheetDraws(ordinaryBook));
  const ordinarySheet = drawSheetRows(ordinaryBook, drawHelperRows(ordinaryBook, 'draw-4'), sheetDraws(ordinaryBook), ordinaryColumns, true);
  const ordinaryTotals = Object.fromEntries(ordinarySheet.filter((row) => row.kind === 'total').map((row) => [row.key, row.totals]));
  for (const key of ['total', 'change-orders-total', 'whole-job'] as const) {
    assert.equal(typeof ordinaryTotals[key]!.approvedCents, 'number', `${key} keeps numeric Approved on an ordinary job`);
    assert.equal(typeof ordinaryTotals[key]!.leftCents, 'number', `${key} keeps numeric Left on an ordinary job`);
    assert.equal(typeof ordinaryTotals[key]!.finalCents, 'number', `${key} keeps numeric Final on an ordinary job`);
    assert.equal(typeof ordinaryTotals[key]!.differenceCents, 'number', `${key} keeps numeric Difference on an ordinary job`);
  }
  const ordinary = ok(cedar.call('draws.get_book')).data;
  assert.equal('heldHistory' in ordinary, false);
  assert.equal('billingHeld' in ordinary.summary, false);
  assert.equal(typeof ordinary.summary.contractCents, 'number');
  assert.equal(typeof ordinary.summary.leftCents, 'number');
  const ordinaryDraw = ok(cedar.call('draws.get_draw', { drawId: 'draw-4' })).data;
  assert.equal('heldHistory' in ordinaryDraw, false);
  assert.equal(typeof ordinaryDraw.wholeJob.leftCents, 'number');
  assert.equal('heldHistory' in ordinaryExpected, false);
});

test('held carryover preserves closures and blocks fixed-price finish/reopen and customer-draw balance movements while ordinary jobs stay unchanged', (t) => {
  const { directory, store, pine } = setup(t);
  const cedar = prepare(store, cedarJobId, cedarEstimateImport(), Object.keys(files) as (keyof typeof files)[]);

  // Positive unused closed-line variant: carried closed p6 has 17000 unused (100000 - 80000 - 3000) and open p8 has 15000 unused.
  const positiveHeld = pineHeldHistory();
  positiveHeld.draws[1].entries = positiveHeld.draws[1].entries.map((entry: Row) => entry.lineId === 'p6' ? { ...entry, currentCents: 80000 } : entry);
  positiveHeld.draws[1].customerChargeCents -= 20000;
  positiveHeld.draws[2].entries = positiveHeld.draws[2].entries.map((entry: Row) => entry.lineId === 'p8' ? { ...entry, currentCents: 80000 } : entry);
  positiveHeld.draws[2].customerChargeCents -= 20000;
  ok(pine.importIt('import-pine-positive-closed', positiveHeld));
  ok(cedar.importIt('import-cedar-ordinary-control', cedarHistory()));

  const beforeBook = ok(pine.call('draws.get_book'));
  assert.equal(beforeBook.data.contingency.fundedCents, null);
  assert.equal(beforeBook.data.contingency.releasedCents, 0);
  assert.equal(beforeBook.data.contingency.allocatedCents, null);
  assert.equal(beforeBook.data.contingency.remainingCents, null);
  assert.deepEqual(beforeBook.data.customerDrawSources, []);

  const beforeRevision = pine.record().revision;
  const beforeBytes = storeBytes(directory);
  const rev = beforeRevision;

  // Every fixed-price finish/reopen, carried-closure mark_line_done, and customer-draw path refuses carried_billing_held,
  // and attempting mark_line_done(false) on closed carried line p6 cannot unlock its saved draft amount (3000).
  for (const [op, input] of [
    ['draws.line_finish_quote', { drawId: 'pine-draw-4', lineId: 'p6' }],
    ['draws.line_finish_quote', { drawId: 'pine-draw-4', lineId: 'p8' }],
    ['draws.reopen_line', { baseRevision: rev, requestId: 'reopen-p6', drawId: 'pine-draw-4', lineId: 'p6', confirmedRevision: rev, confirmedCents: 0 }],
    ['draws.finish_line', { baseRevision: rev, requestId: 'finish-p6', drawId: 'pine-draw-4', lineId: 'p6', confirmedRevision: rev, confirmedCents: 17000 }],
    ['draws.finish_line', { baseRevision: rev, requestId: 'finish-p8', drawId: 'pine-draw-4', lineId: 'p8', confirmedRevision: rev, confirmedCents: 15000 }],
    ['draws.mark_line_done', { baseRevision: rev, requestId: 'mark-p6-false', lineId: 'p6', done: false }],
    ['draws.set_line_amount', { baseRevision: rev, requestId: 'amt-p6-after-mark', drawId: 'pine-draw-4', lineId: 'p6', currentCents: 0 }],
    ['draws.mark_line_done', { baseRevision: rev, requestId: 'mark-p6-true', lineId: 'p6', done: true }],
    ['draws.mark_line_done', { baseRevision: rev, requestId: 'mark-p8-true', lineId: 'p8', done: true }],
    ['draws.record_customer_draw', { baseRevision: rev, requestId: 'cd-p8', customerDrawId: 'cd-pine-p8', sourceLineId: 'p8', amountCents: 5000, description: 'Synthetic held line draw', date: today, confirmedRevision: rev, confirmedAvailableCents: 15000 }],
    ['draws.record_customer_draw', { baseRevision: rev, requestId: 'cd-pool', customerDrawId: 'cd-pine-pool', sourceLineId: null, amountCents: 1000, description: 'Synthetic held pool draw', date: today, confirmedRevision: rev, confirmedAvailableCents: 0 }],
    ['draws.reverse_customer_draw', { baseRevision: rev, requestId: 'cd-rev', customerDrawId: 'cd-missing', confirmedRevision: rev, confirmedCents: 5000 }],
  ] as [string, Row][]) {
    refused(pine.call(op, input), 'carried_billing_held');
  }

  // Bytes, revision, Contingency ledger, carried closure, and closed line draft amount are completely untouched.
  assert.deepEqual(storeBytes(directory), beforeBytes);
  const afterHeld = pine.record();
  assert.equal(afterHeld.revision, beforeRevision);
  assert.equal(afterHeld.book.lines.find((line) => line.lineId === 'p6')?.done, true);
  assert.equal(afterHeld.book.draws.find((draw) => draw.drawId === 'pine-draw-4')?.entries.find((entry) => entry.lineId === 'p6')?.currentCents, 3000);
  assert.ok(afterHeld.book.transfer?.closedLines?.some((entry) => entry.lineId === 'p6'));
  assert.equal(afterHeld.book.contingency.fundedCents, null);
  assert.equal(afterHeld.book.lineFinishMovements ?? undefined, undefined);
  assert.equal(afterHeld.book.customerDraws ?? undefined, undefined);

  // Unrelated editable fields (notes, manual cost) remain editable on the held book.
  ok(pine.write('draws.set_line_note', { drawId: 'pine-draw-4', lineId: 'p8', note: 'Synthetic held working note' }));
  ok(pine.write('draws.set_manual_cost', { lineId: 'p8', manualCostCents: 45000 }));
  assert.equal(pine.record().book.lines.find((line) => line.lineId === 'p8')?.manualCostCents, 45000);

  // Persisted historical customer-draw and line-release records stay readable on a held book, while reversal stays refused.
  const drawsPath = join(directory, 'draws.json');
  const persisted = JSON.parse(readFileSync(drawsPath, 'utf8')) as Row;
  persisted.jobs[pineJobId].book.lineFinishMovements = [{
    kind: 'release', lineId: 'p7', drawId: 'pine-draw-4', cents: 1200,
    actor: agent, at: now, requestId: 'hist-rel-1',
  }];
  persisted.jobs[pineJobId].book.customerDraws = [{
    customerDrawId: 'cd-hist-1', sourceLineId: 'p8', sourceLabel: 'Synthetic p8',
    amountCents: 2500, description: 'Synthetic historic customer draw', date: '2026-11-01',
    actor: agent, at: now, requestId: 'hist-cd-1',
  }];
  writeFileSync(drawsPath, `${JSON.stringify(persisted)}\n`, 'utf8');
  const beforeHistoricRefusal = storeBytes(directory);
  const historicRev = pine.record().revision;
  refused(pine.call('draws.reverse_customer_draw', {
    baseRevision: historicRev, requestId: 'rev-hist-cd-1', customerDrawId: 'cd-hist-1',
    confirmedRevision: historicRev, confirmedCents: 2500,
  }), 'carried_billing_held');
  refused(pine.call('draws.reopen_line', {
    baseRevision: historicRev, requestId: 'reopen-hist-p7', drawId: 'pine-draw-4', lineId: 'p7',
    confirmedRevision: historicRev, confirmedCents: 1200,
  }), 'carried_billing_held');
  assert.deepEqual(storeBytes(directory), beforeHistoricRefusal);
  const historicRead = ok(pine.call('draws.get_draw', { drawId: 'pine-draw-4' })).data;
  assert.equal((historicRead.helperRows as Row[]).find((row) => row.lineId === 'p7')?.releasedCents, 1200);
  assert.equal(pine.record().book.customerDraws?.[0]?.reversal, undefined);

  // Ordinary control (unheld Cedar): cost entry, line release, reopening, and customer-draw post/reverse stay unchanged.
  ok(cedar.write('draws.set_manual_cost', { lineId: 'roof', manualCostCents: 400000 }));
  ok(cedar.write('draws.set_line_amount', { drawId: 'draw-4', lineId: 'roof', currentCents: 100000 }));
  const finishQuote = ok(cedar.call('draws.line_finish_quote', { drawId: 'draw-4', lineId: 'roof' })).data;
  assert.deepEqual([finishQuote.action, finishQuote.confirmedCents], ['finish_line', 49499]);
  ok(cedar.write('draws.finish_line', {
    drawId: 'draw-4', lineId: 'roof', confirmedRevision: finishQuote.confirmedRevision, confirmedCents: finishQuote.confirmedCents,
  }));
  assert.equal(ok(cedar.call('draws.get_book')).data.contingency.releasedCents, 49499);
  const reopenQuote = ok(cedar.call('draws.line_finish_quote', { drawId: 'draw-4', lineId: 'roof' })).data;
  assert.deepEqual([reopenQuote.action, reopenQuote.confirmedCents], ['reopen_line', 49499]);
  ok(cedar.write('draws.reopen_line', {
    drawId: 'draw-4', lineId: 'roof', confirmedRevision: reopenQuote.confirmedRevision, confirmedCents: reopenQuote.confirmedCents,
  }));
  assert.equal(ok(cedar.call('draws.get_book')).data.contingency.releasedCents, 0);
  const cedarBook = ok(cedar.call('draws.get_book'));
  const roofSource = (cedarBook.data.customerDrawSources as Row[]).find((src) => src.sourceLineId === 'roof');
  assert.equal(roofSource?.availableCents, 49499);
  ok(cedar.write('draws.record_customer_draw', {
    customerDrawId: 'cd-cedar-1', sourceLineId: 'roof', amountCents: 5000,
    description: 'Synthetic Cedar fixture', date: today,
    confirmedRevision: cedarBook.revision, confirmedAvailableCents: roofSource!.availableCents,
  }));
  const afterCedarDraw = cedar.record().revision;
  ok(cedar.write('draws.reverse_customer_draw', {
    customerDrawId: 'cd-cedar-1', confirmedRevision: afterCedarDraw, confirmedCents: 5000,
  }));
  assert.ok(cedar.record().book.customerDraws?.[0]?.reversal);
});
