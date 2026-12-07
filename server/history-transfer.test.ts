// The Draw history transfer carries submitted Draws into a new book with their identifiers, dates, billed cents, earlier
// versions and filed originals exactly as declared, and creates no invoice, signing, acceptance date or new paper.
// It checks the whole history before one store write, replays, refuses with nothing written, keeps carried approved
// cents through a re-acceptance, and leaves the next working Draw with the right prior billing and today's signing and
// issue gates. Synthetic job "Cedar" only, in disposable stores (money matrix: records PLAN.md, section 9).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { cedarEstimateImport, cedarHistory, cedarJobId, files } from '../checks/history-transfer-fixture.ts';
import { buildDraftPacketPreview } from '../src/draws/packet.ts';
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
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

type Row = Record<string, any>;

function storeBytes(store: JobStore) {
  const files: Record<string, string> = {};
  for (const name of readdirSync(store.directory, { recursive: true }) as string[]) {
    const path = join(store.directory, name);
    if (statSync(path).isFile()) files[name] = readFileSync(path, 'base64');
  }
  return files;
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

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-history-transfer-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const run = (name: string, input: Row, owner = true) => runOperation(store, name, input, agent, () => now, () => today, owner);
  const call = (name: string, input: Row = {}) => run(name, { jobId, ...input });
  const job = ok(run('estimate.import', cedarEstimateImport()));
  const revision = job.revision as number;
  const keep = (name: keyof typeof files) => call('draws.keep_history_original', {
    sha256: files[name]!.document.sha256, byteLength: files[name]!.document.byteLength, documentBase64: files[name]!.bytes.toString('base64'),
  });
  const check = (history: Row = cedarHistory(), expectedEstimateRevision = revision) => call('draws.check_history', { expectedEstimateRevision, history });
  const importIt = (requestId: string, history: Row = cedarHistory(), reviewedDigest?: string) => {
    const digest = reviewedDigest ?? (ok(check(history)).historyDigest as string);
    return call('draws.import_history', { requestId, expectedEstimateRevision: revision, reviewedDigest: digest, history });
  };
  const record = () => drawsStoreFor(store).read(jobId)!;
  const write = (name: string, input: Row = {}) => call(name, { baseRevision: record().revision, requestId: `${name}-${record().revision}`, ...input });
  return { directory, store, run, call, revision, keep, check, importIt, record, write };
}

function keepAll(s: ReturnType<typeof setup>) {
  for (const name of Object.keys(files) as (keyof typeof files)[]) ok(s.keep(name));
}

test('the money matrix: each carried Draw keeps its submitted cents, number, date and originals; the transfer adds no invoice or acceptance', (t) => {
  const s = setup(t);
  keepAll(s);
  assert.equal(ok(s.keep('d1')).alreadyKept, true, 'the same original again changes nothing');

  const checked = ok(s.check());
  const expected = checked.expected;
  assert.match(checked.historyDigest, /^[a-f0-9]{64}$/);
  assert.equal(existsSync(join(s.directory, 'draws.json')), false, 'check_history writes nothing');
  assert.deepEqual(expected.draws.map((draw: Row) => [draw.drawNumber, draw.submittedOn, draw.totalCents, draw.subtotalCents, draw.taxCents, draw.rebuildTaxCents,
    draw.priorBilledCents, draw.billedToDateCents, draw.leftToBillCents]), [
    [1, '2026-09-15', 579900, 539515, 40385, 40385, 0, 579900, 1748499],
    [2, '2026-10-15', 794125, 733605, 60520, 60521, 579900, 1374025, 1062624],
    [3, '2026-11-15', 724000, 670727, 53273, 53273, 1374025, 2098025, 338624],
  ]);
  assert.deepEqual(expected.draws.map((draw: Row) => draw.taxDifferenceCents), [0, -1, 0], 'the submitted tax is kept where Projects would calculate 1 cent more');
  const roof = expected.lines.find((item: Row) => item.lineId === 'roof');
  assert.deepEqual([roof.approvedCents, roof.estimateCents, roof.billedCents, roof.draftCents, roof.leftCents], [649499, 649500, 500000, 149499, 0]);
  assert.deepEqual(expected.contingency, { fundedCents: 200000, issuedCents: 65000, draftCents: 10000, leftCents: 125000 });
  assert.deepEqual(expected.draft, { drawId: 'draw-4', numberWhenIssued: 4, totalCents: 213624, blockers: ['contract_not_signed'] });

  const imported = ok(s.importIt('import-1'));
  assert.equal(imported.replayed, false);
  assert.equal(imported.revision, 1);
  assert.equal(imported.data.historyDigest, checked.historyDigest);
  const { book, history } = s.record();
  assert.deepEqual(history.map((entry) => entry.operation), ['draws.import_history']);
  assert.equal(ok(s.call('estimate.read')).revision ?? s.revision, s.revision, 'the job revision is unchanged');
  assert.equal(existsSync(join(s.directory, 'billing.json')), false, 'no invoice or Billing record');

  const issued = book.draws.filter((draw) => draw.status === 'issued');
  assert.deepEqual(issued.map((draw) => [draw.drawId, draw.issue!.drawNumber, draw.issue!.issuedAt, draw.issue!.snapshot.issueDate, (draw.issue!.original as { sha256: string }).sha256]), [
    ['draw-1', 1, '2026-09-15', '2026-09-15', files.d1!.document.sha256],
    ['draw-2', 2, '2026-10-15', '2026-10-15', files.d2!.document.sha256],
    ['draw-3', 3, '2026-11-15', '2026-11-15', files.d3!.document.sha256],
  ]);
  for (const draw of issued) {
    assert.equal(draw.issue!.invoiceId, undefined, 'no invoice');
    assert.equal(draw.issue!.paper, undefined, 'no Projects paper');
    assert.equal(draw.issue!.preparedInvoice, undefined);
    const snapshot = draw.issue!.snapshot as Row;
    for (const absent of ['paper', 'invoiceCharges', 'invoiceLines']) assert.equal(absent in snapshot, false, `${absent} is not invented`);
    assert.equal('taxableCents' in snapshot.totals, false);
  }
  assert.equal(issued[0]!.entries.find((entry) => entry.lineId === 'frame')!.note, 'Synthetic framing to plate');
  assert.deepEqual(issued[1]!.priorIssues, [{ invoiceId: null, drawNumber: 2, issueDate: '2026-10-10', requestId: 'import-1', original: files['d2-v1']!.document, customerChargeCents: 780000 }]);
  assert.deepEqual(issued[2]!.priorIssues!.map((prior) => [prior.issueDate, (prior.original as { sha256: string }).sha256, prior.customerChargeCents]), [
    ['2026-11-05', files['d3-v1']!.document.sha256, null], ['2026-11-10', files['d3-v2']!.document.sha256, null],
  ]);
  assert.deepEqual(book.changeOrders!.map((order) => [order.changeOrderId, order.number, order.status, order.approval?.approvedBy, order.approval?.approvedOn, order.approval?.recordedAt]),
    [['co1', 1, 'approved', 'Synthetic Cedar Customer', '2026-10-01', now]]);
  assert.equal(book.lines.find((item) => item.lineId === 'roof')!.approvedCents, 649499);
  assert.deepEqual(book.estimateHistory, [{ kind: 'accepted', estimateRevision: s.revision, actor: agent, at: now, transferred: true }]);
  assert.equal(book.acceptedPackets, undefined, 'no accepted packet: no proposal or contract wording is put on the old agreement');
  assert.deepEqual(book.transfer, { requestId: 'import-1', at: now, actor: agent, estimateRevision: s.revision, historyDigest: checked.historyDigest, sourceAcceptedOn: null });
  assert.equal(book.contract, undefined, 'no signing');

  const lock = ok(s.call('estimate.lock_status'));
  assert.equal(lock.locked, true);
  assert.equal(lock.acceptedRevision, s.revision);
  assert.deepEqual(lock.acceptances ?? [], []);
  assert.equal(ok(s.call('contract.read')).data.status, 'not_signed');

  // The next working Draw sees the carried billing as prior and keeps its number.
  const preview = buildDraftPacketPreview(book as DrawBook, 'draw-4');
  assert.equal(preview.drawNumber, 4);
  assert.deepEqual([preview.totals.priorBilledCents, preview.totals.billedToDateCents, preview.totals.contractCents, preview.totals.balanceCents],
    [2098025, 2311649, 2436649, 125000]);
  assert.deepEqual(preview.contingency.priorRows!.map((item) => [item.drawNumber, item.amountCents]), [[2, 40000], [3, 25000]]);
  assert.deepEqual([preview.totals.subtotalCents, preview.totals.taxCents], [197343, 16281]);
  assert.deepEqual(ok(s.call('draws.get_draw', { drawId: 'draw-4' })).data.blockers, ['contract_not_signed']);
});

test('replay, request reuse and a second transfer: one book, written once', (t) => {
  const s = setup(t);
  keepAll(s);
  const first = ok(s.importIt('import-1'));
  const bytes = storeBytes(s.store);
  const replay = ok(s.importIt('import-1', cedarHistory(), first.data.historyDigest));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.revision);
  assert.deepEqual(storeBytes(s.store), bytes, 'a replay writes nothing');

  const changed = cedarHistory();
  changed.draws[0].entries[2].note = 'A different body';
  refused(s.run('draws.import_history', { jobId, requestId: 'import-1', expectedEstimateRevision: s.revision, reviewedDigest: first.data.historyDigest, history: changed }), 'request_id_reused');
  refused(s.call('draws.import_history', { requestId: 'import-2', expectedEstimateRevision: s.revision, reviewedDigest: first.data.historyDigest, history: cedarHistory() }), 'book_exists');
  refused(s.check(), 'book_exists');
  assert.deepEqual(storeBytes(s.store), bytes);

  // A filed original can only be added before the transfer.
  const late = Buffer.from('%PDF-1.4\n% late synthetic file\n');
  refused(s.call('draws.keep_history_original', { sha256: sha(late), byteLength: late.length, documentBase64: late.toString('base64') }), 'book_exists');
  assert.equal(ok(s.keep('d1')).alreadyKept, true);
});

test('a book made by estimate.accept is refused, and only the owner can transfer', (t) => {
  const s = setup(t);
  keepAll(s);
  const digest = ok(s.check()).historyDigest;
  const before = storeBytes(s.store);
  refused(s.run('draws.import_history', { jobId, requestId: 'x', expectedEstimateRevision: s.revision, reviewedDigest: digest, history: cedarHistory() }, false), 'forbidden');
  const file = files.d1!;
  refused(s.run('draws.keep_history_original', { jobId, sha256: file.document.sha256, byteLength: file.document.byteLength, documentBase64: file.bytes.toString('base64') }, false), 'forbidden');
  refused(s.run('draws.keep_history_original', { jobId: 'no-such-job', sha256: file.document.sha256, byteLength: file.document.byteLength, documentBase64: file.bytes.toString('base64') }), 'unknown_job');
  assert.deepEqual(storeBytes(s.store), before);

  ok(s.call('estimate.accept', { requestId: 'accept', contingencyCents: 200000 }));
  refused(s.call('draws.import_history', { requestId: 'import-1', expectedEstimateRevision: s.revision, reviewedDigest: digest, history: cedarHistory() }), 'book_exists');
});

test('every refusal is narrow and writes nothing, for check and import alike', (t) => {
  const s = setup(t);
  keepAll(s);
  const cases: [string, (history: Row) => void, string][] = [
    ['draw numbers 1, 2, 4', (h) => { h.draws[2].drawNumber = 4; }, 'history_draw_numbers'],
    ['a duplicated number', (h) => { h.draws[2].drawNumber = 2; }, 'history_draw_numbers'],
    ['a row for no billable line', (h) => { h.draws[0].entries.push({ lineId: 'nowhere', currentCents: 1 }); h.draws[0].customerChargeCents += 1; h.draws[0].subtotalCents += 1; }, 'history_lines'],
    ['a billable line with no approved amount', (h) => { h.lines.pop(); }, 'history_lines'],
    ['a duplicated line', (h) => { h.lines.push({ lineId: 'demo', approvedCents: 129900 }); }, 'history_lines'],
    ['a total 1 cent off', (h) => { h.draws[1].customerChargeCents += 1; h.draws[1].subtotalCents += 1; }, 'history_totals'],
    ['subtotal and tax 1 cent off', (h) => { h.draws[1].taxCents += 1; }, 'history_totals'],
    ['the draft past the roof', (h) => { h.draft.entries[0].currentCents = 149500; }, 'history_over_approved'],
    ['Contingency past the pool', (h) => { h.contingencyFundedCents = 70000; }, 'history_over_approved'],
    ['a change order past its amount', (h) => { h.changeOrders[0].amountCents = 100000; }, 'history_over_approved'],
    ['a billed change order with no approver', (h) => { delete h.changeOrders[0].approvedBy; }, 'history_change_order'],
    ['a billed change order with no tax choice', (h) => { delete h.changeOrders[0].taxable; }, 'history_change_order'],
    ['a duplicated change order number', (h) => { h.changeOrders.push({ ...h.changeOrders[0], changeOrderId: 'co2' }); }, 'history_change_order'],
    ['a change order billed before approval', (h) => { h.changeOrders[0].approvedOn = '2026-10-20'; }, 'history_change_order'],
    ['an original never stored', (h) => { h.draws[0].original = { ...h.draws[0].original, sha256: 'a'.repeat(64) }; }, 'history_original'],
    ['an original of the wrong size', (h) => { h.draws[1].earlierVersions[0].original = { ...h.draws[1].earlierVersions[0].original, byteLength: 5 }; }, 'history_original'],
    ['tax added on the Draw total', (h) => { h.taxBasis = 'tax_on_draw_total'; }, 'history_unsupported'],
    ['a Final Draw', (h) => { h.draws[2].final = true; }, 'history_unsupported'],
    ['a credit', (h) => { h.draws[0].entries[0].currentCents = -100; }, 'history_unsupported'],
    ['an acceptance date not proved', (h) => { h.sourceAcceptedOn = '2026-08-01'; }, 'history_unsupported'],
    ['a rate other than the estimate', (h) => { h.taxRateBps = 800; }, 'history_unsupported'],
    ['fractional cents', (h) => { h.draws[0].entries[0].currentCents = 129900.5; }, 'money_not_whole_cents'],
    ['a future date', (h) => { h.draws[2].submittedOn = '2026-12-07'; }, 'history_date'],
    ['Draws out of date order', (h) => { h.draws[1].submittedOn = '2026-09-01'; }, 'history_date'],
    ['an unknown field', (h) => { h.draws[0].invoiceNumber = 'X-1'; }, 'invalid_input'],
  ];
  const before = storeBytes(s.store);
  for (const [name, change, code] of cases) {
    const history = cedarHistory();
    change(history);
    const checked = s.check(history);
    assert.equal(checked.ok, false, name);
    if (!checked.ok) assert.equal(checked.error.code, code, `${name}: ${checked.error.message} ${JSON.stringify(checked.error.details)}`);
    const imported = s.call('draws.import_history', { requestId: `bad-${code}`, expectedEstimateRevision: s.revision, reviewedDigest: 'b'.repeat(64), history });
    assert.equal(imported.ok, false, name);
    if (!imported.ok) assert.ok([code, 'history_review_changed'].includes(imported.error.code), `${name}: ${imported.error.code}`);
    assert.deepEqual(storeBytes(s.store), before, `${name} writes nothing`);
  }
  refused(s.check(cedarHistory(), s.revision + 1), 'history_job_changed');
  refused(s.run('draws.check_history', { jobId: 'no-such-job', expectedEstimateRevision: 1, history: cedarHistory() }), 'unknown_job');
  const digest = ok(s.check()).historyDigest as string;
  const changed = cedarHistory();
  changed.draws[0].entries[2].note = 'Changed after review';
  const review = refused(s.call('draws.import_history', { requestId: 'stale', expectedEstimateRevision: s.revision, reviewedDigest: digest, history: changed }), 'history_review_changed');
  assert.equal(httpStatus({ ok: false, operation: 'draws.import_history', error: review! }), 409);
  assert.deepEqual(storeBytes(s.store), before);
  for (const [name, bytes, code] of [['empty', Buffer.alloc(0), 'document_empty'], ['oversize', Buffer.alloc(8 * 1024 * 1024 + 1), 'document_too_large']] as const) {
    const answer = s.call('draws.keep_history_original', { sha256: sha(bytes), byteLength: Math.max(1, bytes.length), documentBase64: bytes.toString('base64') });
    assert.equal(answer.ok, false, name);
    if (!answer.ok) assert.ok([code, 'invalid_input'].includes(answer.error.code), `${name}: ${answer.error.code}`);
  }
  assert.deepEqual(storeBytes(s.store), before);
});

test('a held draws.json is answered draws_save_busy with nothing saved, and the same request commits once', (t) => {
  const s = setup(t);
  keepAll(s);
  const digest = ok(s.check()).historyDigest;
  const target = join(s.directory, 'draws.json');
  const realRename = fs.renameSync;
  let hold = true;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (hold && String(to) === target) throw Object.assign(new Error('synthetic EBUSY'), { code: 'EBUSY', syscall: 'rename' });
    realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  const input = { requestId: 'import-held', expectedEstimateRevision: s.revision, reviewedDigest: digest, history: cedarHistory() };
  refused(s.call('draws.import_history', input), 'draws_save_busy');
  assert.equal(existsSync(target), false, 'nothing saved');
  hold = false;
  assert.equal(ok(s.call('draws.import_history', input)).replayed, false);
  assert.equal(ok(s.call('draws.import_history', input)).replayed, true);
  assert.deepEqual(s.record().history.map((entry) => entry.requestId), ['import-held']);
});

test('carried Draws keep their originals readable and refuse paths that would invent paper or reopen them', (t) => {
  const s = setup(t);
  keepAll(s);
  ok(s.importIt('import-1'));
  const current = ok(s.call('draws.read_history_original', { drawId: 'draw-2' })).data;
  assert.deepEqual([current.version, current.submittedOn, current.fileName, current.sha256], ['current', '2026-10-15', files.d2!.document.fileName, files.d2!.document.sha256]);
  assert.deepEqual(Buffer.from(current.bytesBase64, 'base64'), files.d2!.bytes);
  const earlier = ok(s.call('draws.read_history_original', { drawId: 'draw-3', sha256: files['d3-v2']!.document.sha256 })).data;
  assert.deepEqual([earlier.version, earlier.submittedOn], ['earlier', '2026-11-10']);
  assert.deepEqual(Buffer.from(earlier.bytesBase64, 'base64'), files['d3-v2']!.bytes);
  refused(s.call('draws.read_history_original', { drawId: 'draw-2', sha256: files.d1!.document.sha256 }), 'unknown_document');

  // paper.draw sets up the shared wording file on its first read, as on any job; the records stay as they were.
  const records = () => { const { 'wording.json': _wording, ...rest } = storeBytes(s.store); return rest; };
  const before = records();
  const reprint = refused(s.call('draws.reprint_packet', { drawId: 'draw-1' }), 'draw_transferred_original');
  assert.match(reprint!.message, /cedar-d1\.pdf/);
  refused(s.call('paper.draw', { drawId: 'draw-1' }), 'paper_not_kept');
  const reopen = refused(s.write('draws.reopen_draw', { drawId: 'draw-3' }), 'invoice_not_void');
  assert.match(reopen!.message, /carried from earlier records/);
  assert.deepEqual(records(), before, 'refusals change nothing');

  // A missing or damaged original is refused by name, never shown.
  const path = join(s.directory, 'bill-documents', jobId, files.d1!.document.sha256);
  unlinkSync(path);
  const missing = refused(s.call('draws.read_history_original', { drawId: 'draw-1' }), 'history_original_unavailable');
  assert.equal(missing!.details!.reason, 'missing');
  writeFileSync(path, Buffer.from('tampered'));
  assert.equal(refused(s.call('draws.read_history_original', { drawId: 'draw-1' }), 'history_original_unavailable')!.details!.reason, 'damaged');
});

test('re-acceptance keeps carried approved cents; a changed billed line is still refused; issued history is kept', (t) => {
  const s = setup(t);
  keepAll(s);
  ok(s.importIt('import-1'));
  const issuedBefore = JSON.stringify(s.record().book.draws.filter((draw) => draw.status === 'issued'));
  ok(s.write('estimate.unlock', { reason: 'Synthetic re-acceptance check' }));
  ok(s.call('estimate.accept', { requestId: 'reaccept', contingencyCents: 200000 }));
  const book = s.record().book;
  assert.equal(book.lines.find((item) => item.lineId === 'roof')!.approvedCents, 649499, 'the carried amount stays (today it would become 649500)');
  assert.deepEqual(book.lines.filter((item) => !item.changeOrderId).map((item) => item.approvedCents), [129900, 1299000, 649499, 50000]);
  assert.equal(JSON.stringify(book.draws.filter((draw) => draw.status === 'issued')), issuedBefore, 'issued Draws are unchanged');
  assert.deepEqual(book.estimateHistory!.map((event) => [event.kind, 'transferred' in event ? event.transferred : undefined]), [
    ['accepted', true], ['unlocked', undefined], ['accepted', undefined],
  ]);
  assert.ok(book.transfer, 'the transfer record is kept');

  // Change the price of a billed line and accept again: refused by name.
  ok(s.write('estimate.unlock', { reason: 'Synthetic price change' }));
  ok(s.call('estimate.put_line', { baseRevision: s.store.readJob(jobId)!.revision, requestId: 'price', lineId: 'frame', unitCostCents: 1000100 }));
  refused(s.call('estimate.accept', { requestId: 'reaccept-2', contingencyCents: 200000 }), 'estimate_line_billed');
});

test('after a synthetic signing, Draft 4 issues as Draw 4 with the carried prior and one new invoice', (t) => {
  const s = setup(t);
  keepAll(s);
  ok(s.importIt('import-1'));
  refused(s.write('draws.issue_draw', { drawId: 'draw-4', issueDate: today }), 'contract_not_signed');
  ok(s.write('contract.record_signed', { signedBy: 'Synthetic Cedar Customer', signedOn: '2026-12-01' }));
  const issued = ok(s.write('draws.issue_draw', { drawId: 'draw-4', issueDate: today }));
  const draw4 = s.record().book.draws.find((draw) => draw.drawId === 'draw-4')!;
  assert.equal(draw4.issue!.drawNumber, 4);
  assert.equal(draw4.issue!.snapshot.totals.priorBilledCents, 2098025);
  assert.equal(draw4.issue!.snapshot.totals.customerChargeCents, 213624);
  const invoices = Object.values(billingStoreFor(s.store).read().invoices);
  assert.equal(invoices.length, 1, 'only Draw 4 is invoiced');
  assert.equal(invoices[0]!.invoiceId, issued.invoice.invoiceId);
});

test('a backup carries every filed original and refuses by name when one is missing or damaged', (t) => {
  const s = setup(t);
  keepAll(s);
  ok(s.importIt('import-1'));
  const manifest = ok(s.run('backup.export', {}));
  const paths = new Map((manifest.entries as Row[]).map((entry) => [entry.path, entry]));
  for (const file of Object.values(files)) {
    const entry = paths.get(`bill-documents/${jobId}/${file.document.sha256}`);
    assert.deepEqual([entry?.sha256, entry?.byteLength], [file.document.sha256, file.document.byteLength], file.document.fileName);
  }

  const path = join(s.directory, 'bill-documents', jobId, files['d2-v1']!.document.sha256);
  const named = { jobId, drawId: 'draw-2', drawNumber: 2, fileName: 'cedar-d2-v1.pdf', sha256: files['d2-v1']!.document.sha256 };
  unlinkSync(path);
  const missing = refused(s.run('backup.export', {}), 'backup_incomplete_draw_original');
  assert.deepEqual(missing!.details, named);
  assert.match(missing!.message, /cedar-d2-v1\.pdf of Draw 2 of job cedar-synthetic is missing or damaged/);
  assert.equal(httpStatus({ ok: false, operation: 'backup.export', error: missing! }), 503);
  writeFileSync(path, Buffer.from('tampered'));
  assert.deepEqual(refused(s.run('backup.export', {}), 'backup_incomplete_draw_original')!.details, named);
  writeFileSync(path, files['d2-v1']!.bytes);
  ok(s.run('backup.export', {}));
});

test('the listener catch-up issues no invoice for a carried Draw', (t) => {
  const s = setup(t);
  keepAll(s);
  ok(s.importIt('import-1'));
  const caughtUp = catchUpDrawInvoices(billingStoreFor(s.store), drawsStoreFor(s.store), now);
  assert.deepEqual([caughtUp.issued, caughtUp.failed], [[], []]);
  assert.equal(existsSync(join(s.directory, 'billing.json')), false, 'no invoice record is written');
});

test('approvals as of a Draw are stated for every line, and its billing stays within them, or the history is refused', (t) => {
  const s = setup(t);
  keepAll(s);
  const approvedThen = (frame: number) => [{ lineId: 'demo', approvedCents: 129900 }, { lineId: 'frame', approvedCents: frame }, { lineId: 'roof', approvedCents: 649499 }, { lineId: 'permit', approvedCents: 50000 }];
  const withDraw = (index: number, change: Row) => { const history = cedarHistory(); Object.assign(history.draws[index], change); return history; };
  const cases: [string, Row, string, Row][] = [
    ['a partial list mixes that date with today', withDraw(0, { approvedThen: [{ lineId: 'frame', approvedCents: 1299000 }] }), 'history_lines', { lineId: 'demo', reason: 'approved_then_incomplete' }],
    ['Draw 1 billed past the frame approved then', withDraw(0, { approvedThen: approvedThen(399999) }), 'history_over_approved', { lineId: 'frame', approvedCents: 399999, billedCents: 400000, reason: 'over_approved_then' }],
    ['Draw 2 billed frame past it by its date', withDraw(1, { approvedThen: approvedThen(899999) }), 'history_over_approved', { lineId: 'frame', approvedCents: 899999, billedCents: 900000, reason: 'over_approved_then' }],
    ['Draw 2 drew past the pool funded then', withDraw(1, { contingencyFundedThen: 39999 }), 'history_over_approved', { fundedCents: 39999, billedCents: 40000, reason: 'over_funded_then' }],
  ];
  for (const [label, history, code, details] of cases) {
    const before = storeBytes(s.store);
    for (const answer of [s.check(history), s.call('draws.import_history', { requestId: `r-${cases.findIndex((item) => item[0] === label)}`, expectedEstimateRevision: s.revision, reviewedDigest: '0'.repeat(64), history })]) {
      if (answer.operation === 'draws.import_history') { refused(answer, 'history_review_changed'); continue; }
      const error = refused(answer, code)!;
      for (const [key, value] of Object.entries(details)) assert.deepEqual(error.details![key], value, `${label}: ${key}`);
    }
    assert.deepEqual(storeBytes(s.store), before, `${label}: nothing written`);
  }

  // Exactly at the approval in force: carried, with that Draw's snapshot on that date's basis and today's approvals on the book.
  const history = withDraw(1, { approvedThen: approvedThen(900000), contingencyFundedThen: 40000 });
  ok(s.importIt('import-then', history));
  const book = s.record().book;
  assert.equal(book.lines.find((line) => line.lineId === 'frame')!.approvedCents, 1299000);
  assert.equal(book.draws.find((draw) => draw.drawId === 'draw-2')!.issue!.snapshot.totals.customerChargeCents, 794125);
});

test('re-acceptance that would recalculate a billed carried line through its tax choice or the rate is refused, and nothing changes', (t) => {
  const s = setup(t);
  keepAll(s);
  ok(s.importIt('import-1'));
  const before = JSON.stringify(s.record().book);
  const revision = () => s.store.readJob(jobId)!.revision;
  ok(s.write('estimate.unlock', { reason: 'Synthetic tax choice change' }));
  const unlocked = JSON.stringify({ ...s.record().book, estimateHistory: undefined, revision: undefined });

  ok(s.call('estimate.set_taxable', { baseRevision: revision(), requestId: 'roof-untaxed', lineIds: ['roof'], taxable: false }));
  const flag = refused(s.call('estimate.accept', { requestId: 'reaccept-flag', contingencyCents: 200000 }), 'estimate_line_billed')!;
  assert.deepEqual(flag.details, { lineId: 'roof', approvedCents: 649499 });
  assert.match(flag.message, /carried from earlier records with billing/);
  ok(s.call('estimate.set_taxable', { baseRevision: revision(), requestId: 'roof-taxed', lineIds: ['roof'], taxable: true }));

  ok(s.call('estimate.set_tax_rate', { baseRevision: revision(), requestId: 'rate', taxRateBps: 700 }));
  const rate = refused(s.call('estimate.accept', { requestId: 'reaccept-rate', contingencyCents: 200000 }), 'estimate_line_billed')!;
  assert.equal(rate.details!.lineId, 'demo', 'the first billed taxable line is named');
  assert.equal(JSON.stringify({ ...s.record().book, estimateHistory: undefined, revision: undefined }), unlocked, 'the carried book is unchanged');
  assert.ok(JSON.parse(before).transfer);
});

test('a new acceptance prints the estimate\u2019s own figures while the book keeps the carried cents and the carried Draws', (t) => {
  const s = setup(t);
  keepAll(s);
  ok(s.importIt('import-1'));
  const issuedBefore = JSON.stringify(s.record().book.draws.filter((draw) => draw.status === 'issued'));
  ok(s.write('estimate.unlock', { reason: 'Synthetic re-acceptance' }));
  ok(s.call('estimate.accept', { requestId: 'reaccept', contingencyCents: 200000 }));
  const lock = ok(s.call('estimate.lock_status'));
  const roof = (lock.packet.lines as Row[]).find((line) => line.id === 'roof')!;
  assert.equal(roof.chargeCents + roof.taxCents, 649500, 'the new paper states the estimate\u2019s figure');
  const book = s.record().book;
  assert.equal(book.lines.find((line) => line.lineId === 'roof')!.approvedCents, 649499, 'billing keeps the carried figure');
  assert.equal(JSON.stringify(book.draws.filter((draw) => draw.status === 'issued')), issuedBefore, 'carried Draws and their originals are unchanged');
});
