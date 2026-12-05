import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { blockBillingStage } from '../checks/billing-stage-fault.ts';
import { fileURLToPath } from 'node:url';
import {
  billDocumentFromReadAnswer,
  createCommandQueue,
  freshAddIdentity,
  identityAfterOutcome,
  identityForSubmit,
  newerState,
  nextScreenState,
  operationRequestFor,
  readBillDocumentRequestFor,
  reloadRequestFor,
  resultFromOperationAnswer,
  runScreenCommand,
  stateFromReadAnswer,
  type CommandHandler,
  type ScreenState,
} from '../src/draws/client.ts';
import { applyDrawCommand } from '../src/draws/commands.ts';
import { contingencyLedger, lineAvailability, type DrawHelperRow, type DrawTotals } from '../src/draws/engine.ts';
import { customerDrawSources, type RecordCustomerDraw } from '../src/draws/customer-draws.ts';
import { drawJobSummary } from '../src/draws/sheet-figures.ts';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import { buildDraftPacketPreview, reprintPacket, sha256HexBytes } from '../src/draws/packet.ts';
import { finalBalanceSplit } from '../src/documents/draw-paper.ts';
import { formatMoney, type Actor, type ChangeOrder, type DrawBook, type DrawPacketSnapshot } from '../src/draws/model.ts';
import { deriveDraft, setQuantity } from '../src/estimate/model.ts';
import { createDrawsStore, type DrawsStore } from './draws-store.ts';
import { chargeIdFor, createDrawBook, drawsCommandChange, drawsOperations, drawsStoreFor } from './draws-operations.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { billingStoreFor } from './billing-store.ts';
import { paperStore } from './paper-store.ts';
import { catchUpDrawInvoices, issueDrawInvoice } from './draw-invoices.ts';
import { OperationFailure, catalogView, httpStatus, requestHash, runOperation, templates, validActor, type OperationAnswer } from './operations.ts';

type DrawsOperationAnswer = OperationAnswer;
const drawsHttpStatus = httpStatus;
const drawsCatalogView = () => catalogView().filter((entry) => entry.name.startsWith('draws.'));

/** The job store each Draws store in these tests sits beside, so a write runs through the shared catalog. */
const jobStores = new WeakMap<DrawsStore, JobStore>();
function jobStoreOf(store: DrawsStore): JobStore {
  let jobs = jobStores.get(store);
  if (!jobs) {
    jobs = createJobStore(store.directory);
    jobStores.set(store, jobs);
  }
  return jobs;
}

/**
 * Runs a Draws operation through the shared catalog (`runOperation`), as the API, CLI and MCP do. `draws.create_book`
 * is not a catalog operation (only `estimate.accept` creates a book there); these tests start from a synthetic book
 * through the same create path `estimate.accept` uses.
 */
function runDrawsOperation(store: DrawsStore, name: string, input: Record<string, unknown>, actor: unknown, options: { now?: () => string } = {}): DrawsOperationAnswer {
  const clock = options.now ?? (() => new Date().toISOString());
  if (name === 'draws.create_book') {
    try {
      return { ok: true, operation: name, result: createDrawBook({ store, actor: actor as Actor, now: clock }, name, input) };
    } catch (error) {
      if (!(error instanceof OperationFailure)) throw error;
      return { ok: false, operation: 'estimate.accept', error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } };
    }
  }
  return runOperation(jobStoreOf(store), name, input, actor as Actor, clock, () => '2026-11-30');
}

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
  const jobs = createJobStore(directory);
  const store = drawsStoreFor(jobs);
  jobStores.set(store, jobs);
  return store;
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

function seeded(taxRateBps: number | null = 0): DrawsStore {
  const store = freshStore();
  ok(call(store, 'draws.create_book', { requestId: 'create-1', book: syntheticDrawBook(taxRateBps) }));
  return store;
}

function finishFixture(approvedCents: number, fundedCents: number | null, issuedCents: number, ...draftCents: number[]) {
  const store = freshStore();
  const book = syntheticDrawBook(825);
  const lineId = 'ln-walls';
  book.lines = [{ ...book.lines[1]!, label: 'Framing', approvedCents }];
  book.contingency.fundedCents = fundedCents;
  ok(call(store, 'draws.create_book', { requestId: 'fixture', book }));
  const send = (command: string, input: Record<string, unknown> = {}) => ok(write(store, `draws.${command}`, input));
  const add = (drawId: string, currentCents: number) => {
    send('create_draft', { drawId });
    send('set_line_amount', { drawId, lineId, currentCents });
  };
  add('issued', issuedCents);
  send('issue_draw', { drawId: 'issued' });
  for (const [index, cents] of draftCents.entries()) add(`draft-${index + 1}`, cents);
  const read = () => store.read(book.jobId)!;
  const quote = (drawId = 'draft-1') => ok(call(store, 'draws.line_finish_quote', { drawId, lineId })).data as {
    drawId: string; lineId: string; confirmedRevision: number; confirmedCents: number;
  };
  const confirm = (drawId?: string) => {
    const { confirmedRevision, confirmedCents } = quote(drawId);
    return { baseRevision: confirmedRevision, confirmedRevision, confirmedCents, drawId: drawId ?? 'draft-1', lineId };
  };
  return { store, lineId, send, read, quote, confirm };
}

function finishSavedLine(store: DrawsStore, drawId: string, lineId: string, actor: Actor = person) {
  const { data, revision } = ok(call(store, 'draws.line_finish_quote', { drawId, lineId }, actor));
  const { confirmedCents } = data as { confirmedCents: number };
  return ok(write(store, 'draws.finish_line', { drawId, lineId, confirmedCents, confirmedRevision: revision }, actor));
}

function customerFixture(approvedCents: number, fundedCents: number | null, pricing: 'fixed_price' | 'cost_plus' = 'fixed_price') {
  const store = freshStore();
  const template = templates[0]!;
  const jobId = 'job-synthetic-1';
  const draft = deriveDraft(template, jobId);
  const line = draft.lines[0]!;
  const lineId = line.lineId;
  jobStoreOf(store).createJob(jobId, {
    jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '1 Synthetic Way', templateId: template.id, documents: [],
    draft: { ...draft, taxRateBps: 0, items: draft.items.filter((item) => item.itemId === line.itemId),
      lines: [{ ...line, name: 'Framing', quantityThousandths: 1000, unitCostCents: approvedCents, markupBps: 0 }] },
  });
  const accepted = ok(call(store, 'estimate.accept', { requestId: 'accepted', contingencyCents: fundedCents, pricing }));
  assert.equal(accepted.book.lines[0]!.approvedCents, approvedCents);
  const send = (command: string, input: Record<string, unknown>) => ok(write(store, `draws.${command}`, input));
  const read = () => store.read(jobId)!;
  function addDraft(drawId: string, currentCents: number) {
    send('create_draft', { drawId });
    if (currentCents > 0) send('set_line_amount', { drawId, lineId, currentCents });
  }
  ok(write(store, 'contract.record_signed', { signedBy: 'Synthetic Customer', signedOn: '2026-11-17',
    documentBase64: Buffer.from('Synthetic signed contract copy').toString('base64'),
    document: { fileName: 'synthetic-signed.txt', mediaType: 'text/plain' } }));
  function purchase(sourceLineId: string | null, amountCents: number, values: Partial<RecordCustomerDraw> = {}): RecordCustomerDraw {
    const { book, revision } = read();
    return { type: 'record_customer_draw', sourceLineId, customerDrawId: 'customer-purchase', amountCents, confirmedRevision: revision,
      confirmedAvailableCents: customerDrawSources(book).find((choice) => choice.sourceLineId === sourceLineId)?.availableCents ?? 0,
      description: 'Customer purchased engineered lumber', date: '2026-11-18', ...values };
  }
  function change(command: RecordCustomerDraw, requestId = 'record-purchase', actor = person) {
    const { name, input } = operationRequestFor(jobId, { command, requestId, baseRevision: command.confirmedRevision });
    return call(store, name, input, actor);
  }
  function reverse(customerDrawId: string, amountCents: number) {
    const baseRevision = read().revision;
    return write(store, 'draws.reverse_customer_draw', { customerDrawId, confirmedCents: amountCents, confirmedRevision: baseRevision }, agent);
  }
  return { store, lineId, send, read, addDraft, purchase, change, reverse };
}

test('customer use preserves line allocation, draft and issued billing to the cent and reverses in one audited revision', async () => {
  const { store, lineId, read, send, addDraft, purchase, change, reverse } = customerFixture(1_250_000, null);
  addDraft('issued', 680_000);
  send('issue_draw', { drawId: 'issued' });
  addDraft('draft-1', 172_550);
  const before = read();
  const { paper, preparedInvoice } = before.book.draws[0]!.issue!;
  const proposal = before.book.acceptedPackets?.[0]?.proposalPaper;
  assert.ok(paper && preparedInvoice?.invoicePaper && proposal);
  const files = paperStore(store.directory);
  const kept = [paper.sha256, preparedInvoice.invoicePaper.sha256, proposal.sha256];
  const bytes = kept.map((sha) => files.read(sha));
  assert.ok(bytes.every((file) => file.byteLength > 0));
  const signedCopy = ok(call(store, 'contract.read_signed_copy', {})).data;
  const draftPacket = buildDraftPacketPreview(before.book, 'draft-1');
  const command = purchase(lineId, 245_025);
  assert.equal(command.confirmedAvailableCents, 397_450);
  const result = await runScreenCommand({ book: before.book, revision: before.revision }, command, {
    actor: person, onCommand: serverHandler(store, person), requestId: 'record-purchase',
  });
  assert.ok(result.ok, result.error ?? '');
  assert.equal(ok(change(command)).replayed, true);
  const after = read();
  assert.equal(after.revision, before.revision + 1);
  assert.deepEqual(after.book.customerDraws, [{ customerDrawId: 'customer-purchase', amountCents: 245_025,
    sourceLineId: lineId, sourceLabel: 'Framing', description: command.description, date: command.date, actor: person, at: now(), requestId: 'record-purchase' }]);
  assert.deepEqual(drawJobSummary(before.book), { contractCents: 1_250_000, billedCents: 680_000, leftCents: 570_000 });
  assert.deepEqual(drawJobSummary(after.book), { contractCents: 1_250_000, billedCents: 680_000, leftCents: 324_975 });
  const readSource = ok(call(store, 'draws.get_book', {})).data as { customerDrawSources: ReturnType<typeof customerDrawSources> };
  assert.deepEqual(readSource.customerDrawSources, [{ sourceLineId: lineId, label: 'Framing', availableCents: 152_425 }]);
  assert.equal(lineAvailability(after.book, after.book.lines[0]!).workingCents, 1_004_975);
  assert.deepEqual(after.book.draws, before.book.draws);
  assert.deepEqual(after.book.contract, before.book.contract);
  assert.deepEqual(buildDraftPacketPreview(after.book, 'draft-1'), draftPacket);
  assert.deepEqual(kept.map((sha) => files.read(sha)), bytes);
  assert.deepEqual(ok(call(store, 'contract.read_signed_copy', {})).data, signedCopy);
  for (const input of [purchase(lineId, 0), purchase(lineId, 1, { description: '' }),
    purchase(lineId, 1, { description: 'x'.repeat(161) }), purchase(lineId, 1, { date: '2026-11-31' })]) {
    failure(change({ ...input, customerDrawId: 'invalid-details' }, 'failed-details'), 422, 'customer_draw_invalid');
  }
  failure(change(purchase(lineId, 152_426, { customerDrawId: 'other' }), 'too-much'), 422, 'customer_draw_limit');
  assert.equal(failure(write(store, 'draws.set_line_amount', { drawId: 'draft-1', lineId, currentCents: 324_976 }), 422, 'line_customer_draw_limit').details?.maxCurrentCents, 324_975);
  assert.deepEqual(read(), after);
  const exact = { customerDrawId: command.customerDrawId, confirmedCents: 245_025, confirmedRevision: after.revision,
    baseRevision: after.revision, requestId: 'reverse-purchase' };
  const reversed = ok(call(store, 'draws.reverse_customer_draw', exact, agent));
  assert.equal(ok(call(store, 'draws.reverse_customer_draw', exact, agent)).replayed, true);
  assert.equal(read().revision, after.revision + 1);
  assert.deepEqual(reversed.book.customerDraws?.[0], { ...after.book.customerDraws?.[0], reversal: { actor: agent, at: now(), requestId: 'reverse-purchase' } });
  assert.equal(customerDrawSources(reversed.book)[0]?.availableCents, 397_450);
  failure(reverse(command.customerDrawId, 245_025), 409, 'customer_draw_not_active');
  failure(reverse('missing', 245_025), 409, 'customer_draw_not_active');
  send('set_line_amount', { drawId: 'draft-1', lineId, currentCents: 324_976 });
  assert.deepEqual(read().book.draws[0], before.book.draws[0]);
  assert.deepEqual(kept.map((sha) => files.read(sha)), bytes);
  assert.deepEqual(ok(call(store, 'contract.read_signed_copy', {})).data, signedCopy);
});

test('customer Contingency limits include saved charges while paper and contractor totals stay fixed', () => {
  const { store, read, send, addDraft, purchase, change, reverse } = customerFixture(1_250_000, 800_000);
  addDraft('draft-1', 0);
  const row = (rowId: string, amountCents: number) => ({ rowId, description: 'Synthetic fixtures', amountCents, taxable: true });
  send('add_contingency_row', { drawId: 'draft-1', row: row('original-charge', 125_000) });
  const before = read();
  const command = purchase(null, 237_550, { description: 'Owner purchased exterior fixtures', date: '2026-11-19' });
  assert.equal(command.confirmedAvailableCents, 675_000);
  const saved = ok(change(command));
  const ledger = contingencyLedger(saved.book);
  assert.deepEqual([ledger.allocatedCents, ledger.reservedDraftCents, ledger.customerUsedCents, ledger.remainingCents], [800_000, 125_000, 237_550, 437_450]);
  assert.equal(drawJobSummary(saved.book).leftCents, drawJobSummary(before.book).leftCents! - 237_550);
  assert.deepEqual(buildDraftPacketPreview(saved.book, 'draft-1'), buildDraftPacketPreview(before.book, 'draft-1'));
  failure(write(store, 'draws.add_contingency_row', { drawId: 'draft-1', row: row('too-much', 437_451) }), 422, 'contingency_overdraw');
  failure(write(store, 'draws.fund_contingency', { fundedCents: 362_549 }), 422, 'contingency_funding_below_use');
  const reversed = ok(reverse(command.customerDrawId, command.amountCents));
  assert.equal(contingencyLedger(reversed.book).remainingCents, 675_000);
  assert.deepEqual(reversed.book.draws, before.book.draws);
});

test('reversing pool customer use after the Final changes working availability and keeps the issued Final paper', () => {
  const { store, read, send, addDraft, purchase, change, reverse } = customerFixture(1_250_000, 1_015_000);
  addDraft('progress', 680_000);
  send('issue_draw', { drawId: 'progress' });
  addDraft('final', 500_000);
  send('mark_draw_final', { drawId: 'final', final: true });
  const used = ok(change(purchase(null, 5_000)));
  assert.equal(contingencyLedger(used.book).remainingCents, 1_010_000);
  send('issue_draw', { drawId: 'final' });
  const issued = read();
  const { issue } = issued.book.draws.find((draw) => draw.drawId === 'final')!;
  assert.ok(issue?.snapshot.final && issue.paper && issue.preparedInvoice?.invoicePaper);
  const { snapshot } = issue;
  assert.ok(snapshot.schema === 'draw-packet/v2' && snapshot.paper);
  const split = { remainingWorkCents: 70_000, unusedContingencyCents: 1_015_000 };
  assert.deepEqual(finalBalanceSplit(snapshot), split, 'the issued Final prints the unbilled pool, not the working pool');
  assert.equal(snapshot.paper.cover.balanceCents, 1_085_000);
  const files = paperStore(store.directory);
  const kept = [issue.paper.sha256, issue.preparedInvoice.invoicePaper.sha256];
  const bytes = kept.map((sha) => files.read(sha));
  assert.deepEqual(kept, bytes.map((file) => createHash('sha256').update(Buffer.from(file.bytesBase64, 'base64')).digest('hex')));

  const reversed = ok(reverse('customer-purchase', 5_000));
  assert.equal(reversed.revision, issued.revision + 1);
  assert.deepEqual([contingencyLedger(reversed.book).remainingCents, contingencyLedger(reversed.book).customerUsedCents], [1_015_000, 0]);
  assert.equal(drawJobSummary(reversed.book).leftCents, drawJobSummary(issued.book).leftCents! + 5_000);
  assert.deepEqual(reversed.book.draws, issued.book.draws, 'the issued snapshot and its digest are unchanged');
  const reprinted = reprintPacket(reversed.book, 'final');
  assert.ok(reprinted.schema === 'draw-packet/v2');
  assert.deepEqual(finalBalanceSplit(reprinted), split);
  assert.deepEqual(kept.map((sha) => files.read(sha)), bytes, 'the kept packet and invoice PDFs keep their bytes');
});

test('customer draws require owner authority, eligible sources and fresh confirmed cents', () => {
  const { store, lineId, read, send, addDraft, purchase, change } = customerFixture(1_250_000, null);
  addDraft('draft-1', 100);
  const before = read();
  const command = purchase(lineId, 1_249_900);
  const { type, ...fields } = command;
  assert.throws(() => drawsCommandChange(type, before.book, { ...fields, baseRevision: before.revision, requestId: 'forbidden' },
    { store, now, actor: person, lineTransferOwner: false }), { code: 'forbidden' });
  failure(change({ ...command, confirmedAvailableCents: command.confirmedAvailableCents - 1 }), 409, 'customer_draw_confirmation_stale');
  failure(change(purchase(null, 1)), 422, 'customer_draw_source_ineligible');
  send('set_line_note', { drawId: 'draft-1', lineId, note: 'Saved while reviewing the purchase' });
  const changed = read();
  failure(change(command), 409, 'stale_base_revision');
  assert.deepEqual(read(), changed);
  const saved = ok(change(purchase(lineId, 1_249_900)));
  assert.equal(saved.revision, changed.revision + 1);
  assert.equal(ok(change(purchase(lineId, 1_249_900, { ...command, confirmedRevision: changed.revision }))).replayed, true);
  assert.deepEqual(customerDrawSources(saved.book), []);
  assert.equal(saved.book.draws[0]!.entries[0]!.note, 'Saved while reviewing the purchase');
  assert.throws(() => drawsCommandChange('reverse_customer_draw', saved.book, {
    customerDrawId: 'customer-purchase', confirmedCents: 1_249_900, confirmedRevision: saved.revision,
    baseRevision: saved.revision, requestId: 'forbidden-reverse',
  }, { store, now, actor: person, lineTransferOwner: false }), { code: 'forbidden' });

  const costPlus = customerFixture(125_000, 50_000, 'cost_plus');
  failure(costPlus.change(costPlus.purchase(costPlus.lineId, 1)), 422, 'customer_draw_source_ineligible');
  failure(costPlus.change(costPlus.purchase(null, 1)), 422, 'customer_draw_source_ineligible');
  const unverified = seeded();
  failure(write(unverified, 'draws.record_customer_draw', { ...fields, sourceLineId: 'ln-walls', confirmedRevision: 1 }), 422, 'customer_draw_source_ineligible');

  const retired = customerFixture(100_000, 10_000);
  retired.addDraft('final', 1000);
  retired.send('mark_draw_final', { drawId: 'final', final: true });
  retired.send('issue_draw', { drawId: 'final' });
  assert.deepEqual(customerDrawSources(retired.read().book), []);
  failure(retired.change(retired.purchase(retired.lineId, 1)), 422, 'customer_draw_source_ineligible');
});

test('live customer use blocks #137 finish and holds an exact $0.50 return shortfall until reversed', () => {
  const framing = customerFixture(1_250_000, 500_000);
  framing.addDraft('issued', 800_000);
  framing.send('issue_draw', { drawId: 'issued' });
  framing.addDraft('draft-1', 175_027);
  framing.addDraft('draft-2', 100_000);
  const lineId = framing.lineId;
  ok(framing.change(framing.purchase(lineId, 30_000)));
  const active = framing.read();
  const finish = { drawId: 'draft-1', lineId, confirmedRevision: active.revision, confirmedCents: 174_973 };
  failure(call(framing.store, 'draws.line_finish_quote', { drawId: finish.drawId, lineId }), 422, 'line_finish_customer_draw_active');
  failure(write(framing.store, 'draws.finish_line', finish), 422, 'line_finish_customer_draw_active');
  assert.deepEqual(framing.read(), active);
  const undone = ok(framing.reverse('customer-purchase', 30_000));
  const finished = finishSavedLine(framing.store, 'draft-1', lineId, agent);
  assert.equal(finished.revision, undone.revision + 1);
  assert.equal(finished.book.lines[0]!.done, true);
  assert.equal(finished.book.lineFinishMovements?.[0]?.cents, 174_973);
  assert.deepEqual(finished.book.draws, active.book.draws);
  failure(framing.change(framing.purchase(lineId, 1, { customerDrawId: 'new' }), 'finished-source'), 422, 'customer_draw_source_ineligible');

  const pool = customerFixture(10_000, 1000);
  pool.addDraft('issued', 8000);
  pool.send('issue_draw', { drawId: 'issued' });
  pool.addDraft('draft-1', 723);
  const released = finishSavedLine(pool.store, 'draft-1', pool.lineId);
  assert.equal(released.book.lineFinishMovements?.[0]?.cents, 1277);
  const row = { rowId: 'charge-6', description: 'Synthetic contractor charge', amountCents: 600, taxable: false };
  pool.send('add_contingency_row', { drawId: 'draft-1', row });
  const used = ok(pool.change(pool.purchase(null, 450)));
  assert.equal(contingencyLedger(used.book).remainingCents, 1227);
  const saved = pool.read();
  const confirmReturn = { lineId: pool.lineId, drawId: 'draft-1', confirmedCents: 1277 };
  const shortfall = failure(write(pool.store, 'draws.reopen_line', { ...confirmReturn, confirmedRevision: saved.revision }), 422, 'contingency_return_shortfall');
  assert.equal(shortfall.details?.shortfallCents, 50);
  assert.deepEqual(pool.read(), saved);
  const reversed = ok(pool.reverse('customer-purchase', 450));
  const exact = { ...confirmReturn, confirmedRevision: reversed.revision, baseRevision: reversed.revision, requestId: 'return-exact' };
  const returned = ok(call(pool.store, 'draws.reopen_line', exact, agent));
  assert.equal(ok(call(pool.store, 'draws.reopen_line', exact, agent)).replayed, true);
  assert.equal(pool.read().revision, reversed.revision + 1);
  assert.equal(returned.book.lines[0]!.done, false);
  assert.equal(returned.book.lines[0]!.approvedCents, 10_000);
  assert.deepEqual(returned.book.lineFinishMovements?.map(({ kind, cents }) => [kind, cents]), [['release', 1277], ['return', 1277]]);
  assert.equal(contingencyLedger(returned.book).remainingCents, 400);
  assert.deepEqual(returned.book.draws, saved.book.draws);
});

test('finish releases the exact unused cents after issued billing and all drafts, preserving issued bytes', async () => {
  const single = finishFixture(1_250_000, 500_000, 800_000, 275_027);
  const fixture = finishFixture(1_250_000, 500_000, 800_000, 175_027, 100_000);
  for (const { store, lineId, send, read, confirm } of [single, fixture]) {
    const before = read();
    const issued = before.book.draws[0]!.issue!;
    const exact = { ...confirm(), requestId: 'finish-framing' };
    assert.equal(exact.confirmedCents, 174_973);
    const { paper, preparedInvoice } = issued;
    assert.ok(paper && preparedInvoice?.invoicePaper);
    const paperFiles = paperStore(store.directory);
    const priorPacket = paperFiles.read(paper.sha256);
    const priorInvoice = paperFiles.read(preparedInvoice.invoicePaper.sha256);
    const outcome = await runScreenCommand({ book: before.book, revision: before.revision }, {
      type: 'finish_line', drawId: exact.drawId, lineId, confirmedCents: exact.confirmedCents, confirmedRevision: exact.confirmedRevision,
    }, { actor: agent, onCommand: serverHandler(store, agent), requestId: exact.requestId });
    assert.ok(outcome.ok, outcome.error ?? '');
    const next = read();
    assert.equal(next.revision, before.revision + 1);
    assert.deepEqual(next.book.draws, before.book.draws);
    assert.equal(next.book.lines[0]!.approvedCents, 1_250_000);
    assert.deepEqual(next.book.lineFinishMovements, [
      { lineId, drawId: 'draft-1', requestId: exact.requestId, kind: 'release', cents: 174_973, at: now(), actor: agent },
    ]);
    assert.deepEqual(paperFiles.read(paper.sha256), priorPacket);
    assert.deepEqual(paperFiles.read(preparedInvoice.invoicePaper.sha256), priorInvoice);
    const result = ok(call(store, 'draws.finish_line', exact, agent));
    assert.equal(result.replayed, true);
    assert.equal(read().revision, next.revision);
    assert.equal(contingencyLedger(next.book).remainingCents, 674_973);
    const packet = buildDraftPacketPreview(next.book, 'draft-1');
    const rows = packet.paper!.sections.flatMap((section) => section.rows);
    assert.equal(rows.find((row) => row.name === 'Framing')?.values[0], 1_075_027);
    assert.equal(rows.find((row) => row.name === 'Unallocated Contingency')?.values[0], 674_973);
    assert.equal(packet.paper!.sections.length, 2);
    assert.deepEqual(packet.invoiceLines, buildDraftPacketPreview(before.book, 'draft-1').invoiceLines);
    for (const currentCents of [0, 275_028]) {
      failure(write(store, 'draws.set_line_amount', { drawId: 'draft-1', lineId, currentCents }), 422, 'line_billing_locked');
    }
    failure(write(store, 'draws.remove_draft', { drawId: 'draft-1' }), 422, 'line_finish_draft_in_use');
    failure(write(store, 'draws.mark_line_done', { lineId, done: false }), 422, 'line_finish_confirmation_required');
    send('create_draft', { drawId: 'later' });
    failure(write(store, 'draws.set_line_amount', { drawId: 'later', lineId, currentCents: 1 }), 422, 'line_billing_locked');
    send('issue_draw', { drawId: 'draft-1' });
  }
});

test('reopen returns the recorded cents once, or refuses the exact charge-only shortfall', () => {
  for (const funding of [5_000, 1_000]) {
    const { store, lineId, send, read, confirm } = finishFixture(10_000, funding, 8_000, 723);
    send('finish_line', confirm());
    const release = read().book.lineFinishMovements![0]!;
    assert.equal(release.cents, 1_277);
    if (funding === 1_000) {
      send('add_contingency_row', { drawId: 'draft-1', row: {
        rowId: 'charge', description: 'Synthetic charge', amountCents: 1_050, taxable: false, attributedLineId: null, costCode: null,
      } });
      const before = read();
      const refusal = failure(write(store, 'draws.reopen_line', confirm()), 422, 'contingency_return_shortfall');
      assert.equal(refusal.details?.shortfallCents, 50);
      assert.match(refusal.message, /short by \$0\.50/);
      assert.deepEqual(read(), before);
      send('remove_contingency_row', { drawId: 'draft-1', rowId: 'charge' });
    }
    const request = { ...confirm(), requestId: 'reopen-framing' };
    assert.equal(request.confirmedCents, 1_277);
    const before = read();
    const result = send('reopen_line', request);
    assert.equal(result.book.lines[0]!.done, false);
    assert.equal(contingencyLedger(result.book).remainingCents, funding);
    assert.deepEqual(result.book.draws, before.book.draws);
    assert.deepEqual(result.book.lineFinishMovements?.at(-1), {
      kind: 'return', cents: 1_277, actor: person, at: now(), drawId: 'draft-1', requestId: request.requestId,
      lineId, releaseRequestId: release.requestId,
    });
    assert.equal(ok(call(store, 'draws.reopen_line', request)).replayed, true);
    send('set_line_amount', { drawId: 'draft-1', lineId, currentCents: 2_000 });
    assert.equal(ok(call(store, 'draws.reopen_line', request)).latestRevision, read().revision);
    assert.equal(read().book.lineFinishMovements?.length, 2);
  }
});

test('finish handles zero, first pool creation and old Done records without retroactive transfers', () => {
  for (const [saved, released, funding] of [[275_027, 174_973, 0], [450_000, 0, null]] as const) {
    const { store, lineId, send, read, confirm } = finishFixture(1_250_000, null, 800_000, saved);
    const legacy = restoreLegacyDone(store, lineId, read().revision);
    assert.equal(read().book.lineFinishMovements, undefined);
    assert.equal(read().book.contingency.fundedCents, null);
    assert.equal(read().book.lines[0]?.done, true);
    send('mark_line_done', { lineId, done: false });
    assert.equal(read().book.lineFinishMovements, undefined);
    const replayed = ok(call(store, 'draws.mark_line_done', legacy));
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.book.lines[0]?.done, true);
    assert.equal(read().book.lines[0]?.done, false, 'replaying the old save does not close the current line');
    const confirmation = confirm();
    assert.equal(confirmation.confirmedCents, released);
    send('finish_line', confirmation);
    assert.equal(read().book.contingency.fundedCents, funding);
    assert.equal(contingencyLedger(read().book).allocatedCents, released || null);
    assert.equal(read().book.lineFinishMovements?.[0]?.cents, released);
    const discarded = read();
    failure(write(store, 'draws.finish_line', confirmation), 409, 'stale_base_revision');
    assert.deepEqual(read(), discarded);
  }
});

/** Restore a pre-release Done row and its original request the way an upgraded store reads them. */
function restoreLegacyDone(store: DrawsStore, lineId: string, baseRevision: number) {
  const jobId = 'job-synthetic-1';
  const operation = 'draws.mark_line_done';
  const input = { jobId, lineId, baseRevision, requestId: 'old-done', done: true };
  const restored = store.apply(jobId, {
    baseRevision, requestId: input.requestId, contentHash: requestHash(operation, input, person),
    meta: { actor: person, at: now(), operation },
  }, (book) => ({
    book: { ...book, lines: book.lines.map((line) => line.lineId === lineId ? { ...line, done: true } : line) },
    data: null,
  }));
  assert.equal(restored.status, 'accepted');
  return input;
}

test('the shared Done operation refuses a new unconfirmed fixed-price finish without any write', () => {
  const { store, lineId, send, read } = finishFixture(1_250_000, 500_000, 800_000, 275_027);
  const oldRequest = { lineId, done: true, requestId: 'legacy-toggle', baseRevision: read().revision };
  const before = read();
  for (const actor of [person, agent]) {
    const refused = failure(call(store, 'draws.mark_line_done', oldRequest, actor), 422, 'line_finish_quote_required');
    assert.match(refused.message, /draws\.line_finish_quote.*draws\.finish_line/);
    assert.deepEqual(read(), before);
  }
  send('add_change_order', { changeOrder: { changeOrderId: 'co', description: 'Synthetic change', amountCents: 100, taxable: false } });
  send('approve_change_order', { changeOrderId: 'co', approvedBy: 'Synthetic Customer', approvedOn: '2026-11-30' });
  const ordinaryDone = send('mark_line_done', { lineId: 'co', done: true });
  assert.equal(ordinaryDone.book.lines.find((line) => line.lineId === 'co')?.done, true);
  assert.equal(ordinaryDone.book.lineFinishMovements, undefined);
});

test('finish rejects changed, mismatched, overused, issued and unauthorized confirmations', () => {
  const { store, lineId, send, read, confirm } = finishFixture(1_250_000, 500_000, 800_000, 275_027);
  const old = confirm();
  failure(write(store, 'draws.finish_line', { ...old, confirmedCents: 174_974 }), 422, 'line_finish_amount_changed');
  failure(write(store, 'draws.finish_line', { ...old, drawId: 'issued' }), 409, 'draw_issued_locked');
  assert.throws(() => drawsCommandChange('finish_line', read().book, { ...old, requestId: 'unauthorized' },
    { store, actor: person, now, lineTransferOwner: false }), { code: 'line_finish_owner_required' });
  send('set_line_note', { drawId: 'draft-1', lineId, note: 'Keep this note' });
  const before = read();
  failure(write(store, 'draws.finish_line', old), 409, 'stale_base_revision');
  failure(write(store, 'draws.finish_line', { ...old, baseRevision: before.revision }), 409, 'line_finish_confirmation_stale');
  assert.deepEqual(read(), before);
  const overused = finishFixture(1_250_000, 500_000, 800_000, 300_000, 150_001);
  failure(call(overused.store, 'draws.line_finish_quote', { drawId: 'draft-1', lineId }), 422, 'line_finish_ineligible');
  assert.equal(overused.read().book.lineFinishMovements, undefined);
});

test('change orders bill from their own limits and freeze their paperwork across issue, reopen and reissue', () => {
  const store = seeded(825);
  const send = (name: string, input: Record<string, unknown>) => ok(write(store, `draws.${name}`, input));
  const refuse = (name: string, input: Record<string, unknown>, status: number, code: string) =>
    failure(write(store, `draws.${name}`, input), status, code);
  const add = (changeOrderId: string, amountCents: number) => ({
    changeOrder: { taxable: true, changeOrderId, description: 'Add a side door', amountCents, attributedLineId: 'ln-foundation', costCode: 'SYN-DOOR' },
  });
  const approval = (changeOrderId: string) => ({ changeOrderId, approvedBy: 'Synthetic Customer', approvedOn: '2026-11-29' });
  const bill = (drawId: string, lineId: string, currentCents: number) => ({ drawId, lineId, currentCents });
  const newDraw = (drawId: string) => {
    send('create_draft', { drawId });
  };
  const readDraw = (drawId: string) => ok(call(store, 'draws.get_draw', { drawId })).data as { helperRows: DrawHelperRow[]; totals: DrawTotals };
  const register = () => (ok(call(store, 'draws.get_book', {})).data as {
    changeOrders: (ChangeOrder & { billedCents: number; leftToBillCents: number | null })[];
  }).changeOrders;
  const packet = (drawId: string) => ok(call(store, 'draws.reprint_packet', { drawId })).data as DrawPacketSnapshot;

  refuse('add_change_order', add('co-1', 0), 422, 'change_order_amount_zero');
  refuse('add_change_order', add('co-1', -1), 422, 'money_not_whole_cents');
  refuse('add_change_order', add('ln-foundation', 1), 409, 'change_order_exists');
  refuse('add_change_order', add('change-orders', 1), 409, 'change_order_exists');
  send('add_change_order', add('co-draft', 50_000));
  send('update_change_order', { changeOrderId: 'co-draft', changes: { description: 'Second option', amountCents: 51_000, attributedLineId: null } });
  assert.deepEqual([register()[0]?.number, register()[0]?.amountCents, register()[0]?.attributedLineId, register()[0]?.leftToBillCents], [null, 51_000, null, null]);
  send('remove_change_order', { changeOrderId: 'co-draft' });
  assert.deepEqual(register(), []);

  send('add_change_order', add('co-1', 100_000));
  newDraw('d1');
  refuse('set_line_amount', bill('d1', 'co-1', 1), 404, 'unknown_line');
  for (const approvedOn of ['2026-02-30', '2026-12-02']) {
    refuse('approve_change_order', { ...approval('co-1'), approvedOn }, 422, 'approval_date_invalid');
  }
  const approvalWrite = { ...approval('co-1'), baseRevision: store.read('job-synthetic-1')!.revision, requestId: 'approve-co-1' };
  const approved = ok(call(store, 'draws.approve_change_order', approvalWrite, agent));
  assert.deepEqual(approved.book.changeOrders?.[0]?.approval, {
    approvedBy: 'Synthetic Customer', approvedOn: '2026-11-29', recordedAt: now(), actor: agent, requestId: 'approve-co-1',
  });
  assert.equal(approved.book.lines.find((line) => line.lineId === 'co-1')?.categoryId, 'change-orders');
  refuse('update_change_order', { changeOrderId: 'co-1', changes: { amountCents: 100_001 } }, 409, 'change_order_not_draft');
  refuse('rename_line', { lineId: 'co-1', label: 'Different' }, 409, 'change_order_row_fixed');

  newDraw('d2');
  for (const [lineId, limit] of [['ln-foundation', 1_000_000], ['co-1', 100_000]] as const) {
    refuse('set_line_amount', bill('d1', lineId, limit + 1), 422, 'line_ceiling_exceeded');
    send('set_line_amount', bill('d2', lineId, limit - (lineId === 'co-1' ? 60_000 : 20_000) + 1));
  }
  send('set_line_amount', bill('d1', 'ln-foundation', 20_000));
  send('set_line_amount', bill('d1', 'co-1', 60_000));
  refuse('void_change_order', { changeOrderId: 'co-1', reason: 'Synthetic correction' }, 409, 'change_order_billed');
  send('add_contingency_row', { drawId: 'd1', row: { taxable: true, rowId: 'pool-1', description: 'Add drain', amountCents: 12_000, attributedLineId: 'ln-foundation' } });
  const d1 = send('issue_draw', { drawId: 'd1' });
  const d1Invoice = (d1 as WriteResult & { invoice: { invoiceId: string } }).invoice.invoiceId;
  const first = packet('d1');
  assert.equal(first.schema, 'draw-packet/v2');
  assert.deepEqual(first.charges.map((charge) => [charge.kind, charge.amountCents]), [['fixed-price', 20_000], ['change-orders', 60_000], ['contingency', 12_000]]);
  assert.equal(first.charges.reduce((total, charge) => total + charge.amountCents, 0), first.totals.customerChargeCents);
  assert.deepEqual([first.totals.fixedPrice.approvedCents, first.totals.contractCents, first.totals.taxCents], [4_300_000, 4_900_000, 7_012]);
  assert.equal(first.changeOrders[0]?.document, null);
  const frozenFace = ok(billing(store, 'billing.reprint_invoice', { invoiceId: d1Invoice }));
  const lines = (frozenFace as unknown as { face: Face }).face.lines;
  assert.deepEqual(lines, first.invoiceLines);
  assert.deepEqual(lines.map((line) => [line.lineId, line.amountCents]), [['ln-foundation', 18_476], ['co-1', 55_427], ['contingency:pool-1', 11_085]]);

  refuse('issue_draw', { drawId: 'd2' }, 422, 'line_ceiling_exceeded');
  send('set_line_amount', bill('d2', 'ln-foundation', 0));
  refuse('issue_draw', { drawId: 'd2' }, 422, 'line_ceiling_exceeded');
  refuse('set_line_amount', bill('d2', 'co-1', 40_001), 422, 'line_ceiling_exceeded');
  send('set_line_amount', bill('d2', 'co-1', 0));
  const d2Before = readDraw('d2');
  const coRow = d2Before.helperRows.find((row) => row.lineId === 'co-1')!;
  const bidRow = d2Before.helperRows.find((row) => row.lineId === 'ln-foundation')!;
  assert.deepEqual([coRow.ceilingCents, coRow.priorBilledCents, coRow.unusedAllowanceCents], [100_000, 60_000, 40_000]);
  assert.deepEqual([bidRow.approvedCents, bidRow.priorBilledCents, bidRow.unusedAllowanceCents], [1_000_000, 20_000, 980_000]);
  const preview = buildDraftPacketPreview(store.read('job-synthetic-1')!.book, 'd2');
  assert.equal(preview.schema, 'draw-packet/v2');
  assert.equal(preview.changeOrders[0]?.remainingCents, coRow.unusedAllowanceCents);
  assert.deepEqual(preview.charges, [], 'zero amounts are omitted');

  send('add_change_order', add('co-2', 50_000));
  send('approve_change_order', approval('co-2'));
  assert.deepEqual(register().map((order) => [order.number, order.billedCents, order.leftToBillCents]), [[1, 60_000, 40_000], [2, 0, 50_000]]);
  send('set_manual_cost', { lineId: 'co-2', manualCostCents: 0 });
  refuse('void_change_order', { changeOrderId: 'co-2', reason: 'Synthetic cancellation' }, 409, 'change_order_has_costs');
  send('set_manual_cost', { lineId: 'co-2', manualCostCents: null });
  const voidInput = {
    changeOrderId: 'co-2', reason: 'Synthetic cancellation', baseRevision: store.read('job-synthetic-1')!.revision, requestId: 'void-co-2',
  };
  const voided = ok(call(store, 'draws.void_change_order', voidInput));
  assert.equal(voided.book.lines.some((line) => line.lineId === 'co-2'), false);
  refuse('add_change_order', add('co-2', 1), 409, 'change_order_exists');
  send('add_change_order', add('co-3', 25_000));
  send('approve_change_order', approval('co-3'));
  assert.deepEqual(register().map((order) => [order.number, order.status]), [[1, 'approved'], [2, 'void'], [3, 'approved']]);
  const voidReplay = ok(call(store, 'draws.void_change_order', voidInput));
  const approvalReplay = ok(call(store, 'draws.approve_change_order', approvalWrite, agent));
  assert.equal(voidReplay.replayed, true);
  assert.deepEqual(voidReplay.book, voided.book);
  assert.equal(approvalReplay.replayed, true);
  assert.deepEqual(approvalReplay.book, approved.book);

  const document = { fileName: 'signed-synthetic.txt', mediaType: 'text/plain' };
  const bytes = Buffer.from('Synthetic signed copy');
  const documentInput = { changeOrderId: 'co-1', document, documentBase64: bytes.toString('base64') };
  send('attach_change_order_document', documentInput);
  refuse('attach_change_order_document', documentInput, 409, 'change_order_document_exists');
  const copy = ok(call(store, 'draws.read_change_order_document', { changeOrderId: 'co-1' })).data as { bytesBase64: string; sha256: string };
  assert.equal(copy.bytesBase64, documentInput.documentBase64);
  assert.equal(copy.sha256, sha256HexBytes(bytes));
  finishSavedLine(store, 'd2', 'ln-foundation');
  send('set_line_amount', bill('d2', 'co-1', 35_000));
  const second = send('issue_draw', { drawId: 'd2' });
  const d2Invoice = (second as WriteResult & { invoice: { invoiceId: string } }).invoice.invoiceId;
  const d2Packet = packet('d2');
  assert.equal(d2Packet.schema, 'draw-packet/v2');
  assert.deepEqual(d2Packet.changeOrders.map((order) => order.number), [1, 3]);
  assert.deepEqual(d2Packet.changeOrders[0]?.document, { fileName: document.fileName, sha256: copy.sha256 });
  assert.equal(d2Packet.totals.contractCents, 4_925_000);
  assert.deepEqual(packet('d1'), first);
  assert.deepEqual(ok(billing(store, 'billing.reprint_invoice', { invoiceId: d1Invoice })), frozenFace);

  const d2Face = (ok(billing(store, 'billing.reprint_invoice', { invoiceId: d2Invoice })) as unknown as { face: Face }).face;
  ok(voidInvoice(store, d2Invoice, 'void-d2'));
  const reopened = send('reopen_draw', { drawId: 'd2' });
  assert.equal(register()[0]?.leftToBillCents, 40_000, 'reopened amounts stop counting as prior');
  const reopenedPreview = buildDraftPacketPreview(reopened.book, 'd2');
  assert.equal(readDraw('d2').totals.grossCents, 35_000);
  assert.equal(reopenedPreview.totals.customerChargeCents, 35_000);
  send('set_line_amount', bill('d2', 'co-1', 30_000));
  send('issue_draw', { drawId: 'd2' });
  const reissued = packet('d2');
  assert.equal(reissued.schema, 'draw-packet/v2');
  assert.deepEqual(reissued.changeOrders.map((order) => order.changeOrderId), d2Packet.changeOrders.map((order) => order.changeOrderId));
  assert.deepEqual(reissued.groups, d2Packet.groups);
  assert.equal(reissued.drawNumber, d2Packet.drawNumber);
  assert.equal(register().length, 3);
  assert.deepEqual((ok(billing(store, 'billing.reprint_invoice', { invoiceId: d2Invoice })) as unknown as { face: Face }).face, d2Face);
});

test('the catalog follows the shared conventions: names, MCP tools, input schemas, app places', () => {
  const names = drawsOperations.map((operation) => operation.name);
  assert.equal(new Set(names).size, names.length);
  for (const name of ['estimate.accept', 'draws.issue_draw', 'draws.add_contingency_row', 'draws.attach_bill', 'draws.get_draw', 'draws.reprint_packet', 'draws.lookup_bills', 'draws.read_bill_document']) {
    assert.ok(names.includes(name), name);
  }
  const catalog = drawsCatalogView();
  for (const entry of catalog) {
    assert.match(entry.mcpTool, /^draws_[a-z_]+$/);
    assert.equal(entry.idempotent, true, entry.name);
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
  failure(runDrawsOperation(store, 'draws.create_draft', { jobId: 'job-synthetic-1', requestId: 'r9', baseRevision: 2, drawId: 'd9' }, { kind: 'robot' }), 400, 'invalid_input');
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
  ok(write(store, 'draws.set_line_note', { drawId: 'd1', lineId: 'ln-walls', note: 'Synthetic note' }, agent));
  ok(write(store, 'draws.set_line_amount', { drawId: 'd1', lineId: 'ln-foundation', currentCents: 800_000 }));
  const firstIssue = ok(write(store, 'draws.issue_draw', { drawId: 'd1' }, agent));
  const firstSnapshot = (firstIssue.data as { snapshot: DrawPacketSnapshot }).snapshot;
  assert.equal((firstIssue.data as { chargeId: string }).chargeId, chargeIdFor('job-synthetic-1', 'd1'));
  assert.deepEqual(firstIssue.history?.actor, agent);

  ok(write(store, 'draws.create_draft', { drawId: 'd2' }));
  failure(write(store, 'draws.set_line_amount', { drawId: 'd2', lineId: 'ln-foundation', currentCents: 200_001 }), 422, 'line_ceiling_exceeded');
  ok(write(store, 'draws.set_line_amount', { drawId: 'd2', lineId: 'ln-foundation', currentCents: 200_000 }));
  failure(
    write(store, 'draws.add_contingency_row', { drawId: 'd2', row: { taxable: true, rowId: 'c0', description: 'Too much', amountCents: 500_001, attributedLineId: null, costCode: null } }),
    422,
    'contingency_overdraw',
  );
  ok(write(store, 'draws.add_contingency_row', { drawId: 'd2', row: { taxable: true, rowId: 'c1', description: 'Extra footing depth', amountCents: 120_000, attributedLineId: 'ln-foundation', costCode: '03-100' } }));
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
  assert.deepEqual(history.find((entry) => entry.operation === 'draws.set_line_note')?.actor, agent);
  assert.deepEqual(history.find((entry) => entry.operation === 'draws.create_draft')?.actor, person);
});

test('a replayed or concurrent issue deducts Contingency once and keeps one charge id', () => {
  const store = seeded(825);
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  ok(write(store, 'draws.add_contingency_row', { drawId: 'd1', row: { taxable: true, rowId: 'c1', description: 'Synthetic overage', amountCents: 120_000, attributedLineId: null, costCode: null } }));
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
  assert.equal(snapshot.snapshot.totals.taxCents, 9_145);
  assert.equal(record?.history.filter((entry) => entry.operation === 'draws.issue_draw').length, 1);
});

test('tax: a Draw with no tax choice cannot be issued through operations', () => {
  const store = seeded(null);
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  ok(write(store, 'draws.set_line_amount', { drawId: 'd1', lineId: 'ln-walls', currentCents: 10_000 }));
  failure(write(store, 'draws.issue_draw', { drawId: 'd1' }), 422, 'tax_rate_missing');
  failure(write(store, 'draws.set_tax_rate', { drawId: 'd1', taxRateBps: 82_500 }), 400, 'invalid_input');
  failure(write(store, 'draws.set_tax_rate', { drawId: 'd1', taxRateBps: 0 }), 422, 'tax_rate_from_estimate');
  failure(write(store, 'draws.issue_draw', { drawId: 'd1' }), 422, 'tax_rate_missing');
  const zero = seeded(0);
  ok(write(zero, 'draws.create_draft', { drawId: 'd1' }));
  ok(write(zero, 'draws.set_line_amount', { drawId: 'd1', lineId: 'ln-walls', currentCents: 10_000 }));
  ok(write(zero, 'draws.issue_draw', { drawId: 'd1' }));
  failure(call(store, 'draws.reprint_packet', { drawId: 'missing' }), 404, 'unknown_draw');
});

test('the shared operation catalog requires boolean tax choices and saves nothing when refused', () => {
  const store = seeded(825);
  const first = ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  const changeOrder = { changeOrderId: 'co-1', description: 'Synthetic work', amountCents: 100 };
  const row = { rowId: 'c1', description: 'Synthetic work', amountCents: 100 };
  for (const taxable of [undefined, null, 'true', 1]) {
    const orderError = failure(write(store, 'draws.add_change_order', { changeOrder: { ...changeOrder, taxable } }), 400, 'invalid_input');
    assert.equal(orderError.details?.field, 'changeOrder.taxable');
    const chargeError = failure(write(store, 'draws.add_contingency_row', { drawId: 'd1', row: { ...row, taxable } }), 400, 'invalid_input');
    assert.equal(chargeError.details?.field, 'row.taxable');
  }
  assert.equal(store.read('job-synthetic-1')?.revision, first.revision);
  ok(write(store, 'draws.add_change_order', { changeOrder: { ...changeOrder, taxable: false } }, agent));
  const updateError = failure(write(store, 'draws.update_change_order', { changeOrderId: 'co-1', changes: { taxable: 'yes' } }), 400, 'invalid_input');
  assert.equal(updateError.details?.field, 'changes.taxable');
  const changed = ok(write(store, 'draws.update_change_order', { changeOrderId: 'co-1', changes: { taxable: true } }, agent));
  assert.equal(changed.book.changeOrders?.[0]?.taxable, true);
  const added = ok(write(store, 'draws.add_contingency_row', { drawId: 'd1', row: { ...row, taxable: false } }, agent));
  assert.equal(added.book.draws[0]?.contingencyRows[0]?.taxable, false);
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

  ok(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'u1', vendorLabel: 'Sample Concrete', billNumber: 'C-1', description: 'Footing pour', amountCents: 50_000 } }));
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
  // The screen's server-mode reader goes through the same operation and checks the bytes against the SHA-256.
  const request = readBillDocumentRequestFor('job-synthetic-1', 'u1');
  const screenRead = billDocumentFromReadAnswer(runDrawsOperation(store, request.name, request.input, person, { now }), sha256HexBytes);
  assert.equal(screenRead?.name, 'sl-1001.pdf');
  assert.equal(screenRead?.mediaType, 'application/pdf');
  assert.deepEqual(Buffer.from(screenRead?.bytes ?? new Uint8Array()), bytes);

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
  finishSavedLine(store, 'd1', 'ln-grading', agent);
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

// ---------------------------------------------------------------------------------------------------------------
// Review fixes (comment 7287534169)

function readState(store: DrawsStore): ScreenState {
  const request = reloadRequestFor('job-synthetic-1');
  const state = stateFromReadAnswer(runDrawsOperation(store, request.name, request.input, person, { now }));
  assert.ok(state);
  return state;
}

test('review 3: overlapping screen writes run in order against the newest revision, and a stale one reloads', async () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  const handler = serverHandler(store, person);
  let shown: ScreenState = readState(store);
  const queue = createCommandQueue();
  // The screen's own pattern: each queued write starts from what is shown now, and only a newer answer replaces it.
  const send = (command: Parameters<typeof runScreenCommand>[1]) =>
    queue.run(JSON.stringify(command), async () => {
      const outcome = await runScreenCommand(shown, command, { actor: person, onCommand: handler });
      shown = nextScreenState(shown, outcome);
      return outcome;
    });
  const results = await Promise.all([
    send({ type: 'rename_line', lineId: 'ln-paint-a', label: 'Synthetic paint' }),
    send({ type: 'set_line_note', drawId: 'd1', lineId: 'ln-foundation', note: 'Synthetic note' }),
    send({ type: 'set_line_note', drawId: 'd1', lineId: 'ln-foundation', note: 'Synthetic note' }), // Enter followed by blur
    send({ type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 50_000 }),
  ]);
  assert.deepEqual(results.map((result) => result.code), [null, null, null, null]);
  const saved = store.read('job-synthetic-1');
  assert.equal(saved?.revision, 5, 'three writes, not four: the repeat was not sent again');
  assert.equal(shown.revision, saved?.revision);
  assert.deepEqual(shown.book, saved?.book);

  // Someone else writes; the next screen write is stale and changes nothing on screen.
  ok(write(store, 'draws.set_markup', { lineId: 'ln-walls', markupBps: 1500 }, agent));
  const before = shown;
  const rename = { type: 'rename_line', lineId: 'ln-grading', label: 'Synthetic site grading' } as const;
  const stale = await send(rename);
  assert.equal(stale.code, 'stale_base_revision');
  assert.equal(shown, before, 'the old captured state is never put back, and nothing newer is lost');
  // Reload reads the current book; the same change then goes through.
  shown = newerState(shown, readState(store));
  assert.equal(shown.revision, 6);
  const retried = await send(rename);
  assert.equal(retried.ok, true, retried.error ?? '');
  assert.equal(shown.revision, 7);
});

test('review 4: a Contingency add whose answer was lost is retried with the same ids and charges the pool once', async () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  const handler = serverHandler(store, person);
  // The server saves the add, then the answer is lost.
  const losing: CommandHandler = (request, preview) => {
    handler(request, preview);
    throw new Error('connection reset');
  };
  const state = readState(store);
  const content = { taxable: true, description: 'Extra footing', amountCents: 120_000, attributedLineId: 'ln-foundation', costCode: null };
  let identity = identityForSubmit(freshAddIdentity(), JSON.stringify(content));
  const command = (rowId: string) => ({ type: 'add_contingency_row' as const, drawId: 'd1', row: { rowId, ...content } });
  const lost = await runScreenCommand(state, command(identity.rowId), { actor: person, onCommand: losing, requestId: identity.requestId });
  assert.equal(lost.code, 'server_unreachable');
  const reserved = () => contingencyLedger(store.read('job-synthetic-1')?.book ?? syntheticDrawBook()).reservedDraftCents;
  assert.equal(reserved(), 120_000, 'it was saved');
  identity = identityAfterOutcome(identity, lost).identity;

  // Press Add again: same request and row, so the server replays the first answer.
  identity = identityForSubmit(identity, JSON.stringify(content));
  const retry = await runScreenCommand(state, command(identity.rowId), { actor: person, onCommand: handler, requestId: identity.requestId });
  assert.equal(retry.ok, true, retry.error ?? '');
  assert.equal(reserved(), 120_000, 'charged once');
  assert.equal(retry.state.book.draws[0]?.contingencyRows.length, 1);

  // Even after a reload (new base revision) the kept row id refuses a second charge.
  const reloaded = readState(store);
  const again = await runScreenCommand(reloaded, command(identity.rowId), { actor: person, onCommand: handler, requestId: 'add-other-request' });
  assert.equal(again.code, 'contingency_row_exists');
  assert.equal(reserved(), 120_000);
});

test('review 5: every nested ID is checked with the same rule at write time', () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  ok(write(store, 'draws.fund_contingency', { fundedCents: 500_000 }));
  failure(write(store, 'draws.register_bill', { source: 'synthetic_feed', bill: { billId: 'SL 1001', vendorLabel: 'V', billNumber: 'N', description: '', amountCents: 1 } }), 422, 'invalid_id');
  failure(write(store, 'draws.add_contingency_row', { drawId: 'd1', row: { taxable: true, rowId: 'row:1', description: 'x', amountCents: 1, attributedLineId: null, costCode: null } }), 422, 'invalid_id');
  // A row id is trimmed before it is checked and stored, so it can be removed later.
  ok(write(store, 'draws.add_contingency_row', { drawId: 'd1', row: { taxable: true, rowId: '  row-1 ', description: 'x', amountCents: 1, attributedLineId: null, costCode: null } }));
  assert.equal(store.read('job-synthetic-1')?.book.draws[0]?.contingencyRows[0]?.rowId, 'row-1');
  ok(write(store, 'draws.remove_contingency_row', { drawId: 'd1', rowId: 'row-1' }));

  const book = syntheticDrawBook();
  const badLine = { ...book, jobId: 'job-2', lines: book.lines.map((line, index) => (index === 0 ? { ...line, lineId: 'ln walls' } : line)) };
  failure(runDrawsOperation(freshStore(), 'draws.create_book', { jobId: 'job-2', requestId: 'c', book: badLine }, person, { now }), 422, 'book_field_invalid');
  const badCategory = { ...book, jobId: 'job-2', categories: [{ categoryId: 'cat site', name: 'Site' }] };
  failure(runDrawsOperation(freshStore(), 'draws.create_book', { jobId: 'job-2', requestId: 'c', book: badCategory }, person, { now }), 422, 'book_field_invalid');
  // Engine level: a draft id with a space is refused too.
  assert.throws(() => applyDrawCommand(book, { type: 'create_draft', drawId: 'draft 1' }, { actor: person, requestId: 'r', now: now(), chargeId: '' }), /invalid_id/);
});

test('review 6: an unattached bill can be corrected or removed, and a file can be attached to an indexed bill', () => {
  const store = seeded();
  ok(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'm1', vendorLabel: 'Sample Concrete', billNumber: 'C-1', description: 'Footing', amountCents: 5_000_000 } }));
  // Mistyped amount: corrected in place, no false bill number needed.
  ok(write(store, 'draws.update_bill', { billId: 'm1', changes: { amountCents: 50_000 } }));
  assert.equal(store.read('job-synthetic-1')?.book.bills[0]?.amountCents, 50_000);
  // A correction that collides with another bill is still a duplicate.
  ok(write(store, 'draws.register_bill', { source: 'synthetic_feed', bill: { billId: 'f1', vendorLabel: 'Sample Lumber', billNumber: 'L-9', description: 'Lumber', amountCents: 10_000 } }));
  failure(write(store, 'draws.update_bill', { billId: 'm1', changes: { vendorLabel: 'sample lumber', billNumber: 'L 9' } }), 409, 'duplicate_bill');
  // Attached bills are locked until returned to unresolved.
  ok(write(store, 'draws.attach_bill', { billId: 'm1', lineId: 'ln-foundation' }));
  failure(write(store, 'draws.update_bill', { billId: 'm1', changes: { amountCents: 1 } }), 422, 'bill_attached_locked');
  failure(write(store, 'draws.remove_bill', { billId: 'm1' }), 422, 'bill_attached_locked');
  ok(write(store, 'draws.detach_bill', { billId: 'm1' }));
  ok(write(store, 'draws.remove_bill', { billId: 'm1' }));
  assert.deepEqual(store.read('job-synthetic-1')?.book.bills.map((bill) => bill.billId), ['f1']);
  // The same vendor bill can now be entered again, correctly.
  ok(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'm2', vendorLabel: 'Sample Concrete', billNumber: 'C-1', description: 'Footing', amountCents: 50_000 } }));

  // A feed bill gets a file later; the fingerprint and size come from the bytes, which read back.
  const bytes = new TextEncoder().encode('%PDF-1.4 synthetic lumber bill');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  ok(write(store, 'draws.attach_bill_document', { billId: 'f1', documentBase64: Buffer.from(bytes).toString('base64'), document: { fileName: 'lumber.pdf', mediaType: 'application/pdf' } }));
  const feed = store.read('job-synthetic-1')?.book.bills.find((bill) => bill.billId === 'f1');
  assert.equal(feed?.documentSha256, sha256);
  assert.deepEqual(feed?.document, { fileName: 'lumber.pdf', mediaType: 'application/pdf', byteLength: bytes.byteLength, sha256 });
  const read = ok(call(store, 'draws.read_bill_document', { billId: 'f1' })).data as { bytesBase64: string };
  assert.equal(read.bytesBase64, Buffer.from(bytes).toString('base64'));
  failure(write(store, 'draws.attach_bill_document', { billId: 'f1', documentBase64: Buffer.from('other').toString('base64') }), 422, 'bill_document_exists');
  failure(write(store, 'draws.attach_bill_document', { billId: 'm2', documentBase64: Buffer.from(bytes).toString('base64') }), 409, 'duplicate_bill');
  failure(write(store, 'draws.attach_bill_document', { billId: 'm2', documentBase64: Buffer.from('x').toString('base64'), document: { sha256: 'a'.repeat(64) } }), 422, 'document_digest_mismatch');

  // A fingerprint without bytes is refused, so a bill can never point at a file that is not stored.
  const dangling = failure(
    write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'm3', vendorLabel: 'V', billNumber: 'N-3', description: '', amountCents: 1, documentSha256: 'b'.repeat(64) } }),
    422,
    'document_invalid',
  );
  assert.match(dangling.message, /attach the file/);

  // The screen adapter sends the bytes and lets the server work out the fingerprint.
  const request = operationRequestFor('job-synthetic-1', {
    command: { type: 'attach_bill_document', billId: 'm2', document: { fileName: 'c.pdf', mediaType: 'application/pdf', byteLength: 3, sha256: 'c'.repeat(64) } },
    requestId: 'r-attach',
    baseRevision: 9,
    documentBytes: new Uint8Array([1, 2, 3]),
  });
  assert.equal(request.name, 'draws.attach_bill_document');
  assert.deepEqual(request.input.document, { fileName: 'c.pdf', mediaType: 'application/pdf' });
  assert.equal(request.input.documentBase64, 'AQID');
});

test('review 9: a replay returns the book its original write saved, and the screen reloads when the server has moved on', async () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  const base = store.read('job-synthetic-1')?.revision ?? 0;
  const noteInput = { requestId: 'note-1', baseRevision: base, drawId: 'd1', lineId: 'ln-foundation', note: 'Synthetic note' };
  const first = ok(call(store, 'draws.set_line_note', noteInput));
  // Another write lands before the retry.
  finishSavedLine(store, 'd1', 'ln-walls', agent);
  const replay = ok(call(store, 'draws.set_line_note', noteInput)) as WriteResult & { bookRevision: number };
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.revision);
  assert.equal(replay.bookRevision, first.revision);
  assert.equal(replay.latestRevision, first.revision + 1);
  assert.deepEqual(replay.book, first.book, 'the original revision snapshot, not the current book');
  assert.equal(replay.book.lines.find((line) => line.lineId === 'ln-walls')?.done, false);

  // The adapter pairs the book with its own revision and flags that the server is ahead.
  const result = resultFromOperationAnswer(call(store, 'draws.set_line_note', noteInput));
  assert.equal(result.ok && result.revision, first.revision);
  assert.equal(result.ok && result.latestRevision, first.revision + 1);
  const outcome = await runScreenCommand({ book: first.book, revision: base }, { type: 'set_line_note', drawId: 'd1', lineId: 'ln-foundation', note: 'Synthetic note' }, {
    actor: person,
    requestId: 'note-1',
    onCommand: serverHandler(store, person),
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.needsReload, true);
  // After the reload the next write is based on the newest revision and is not falsely stale.
  const reloaded = readState(store);
  assert.equal(reloaded.revision, first.revision + 1);
  const next = await runScreenCommand(reloaded, { type: 'rename_line', lineId: 'ln-grading', label: 'Synthetic grading' }, { actor: person, onCommand: serverHandler(store, person) });
  assert.equal(next.ok, true, next.error ?? '');
  assert.equal(next.needsReload, false);
});

test('nested book, row and bill inputs refuse unknown fields instead of dropping them', () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  ok(write(store, 'draws.fund_contingency', { fundedCents: 500_000 }));
  const row = failure(write(store, 'draws.add_contingency_row', { drawId: 'd1', row: { taxable: true, rowId: 'r1', description: 'x', amountCents: 1, attributedLine: 'ln-walls', costCode: null } }), 400, 'invalid_input');
  assert.match(row.message, /row\.attributedLine/);
  failure(write(store, 'draws.register_bill', { source: 'synthetic_feed', bill: { billId: 'b1', vendorLabel: 'V', billNumber: 'N', description: '', amountCent: 1 } }), 400, 'invalid_input');
  failure(write(store, 'draws.update_bill', { billId: 'b1', changes: { amount: 1 } }), 400, 'invalid_input');
  const book = syntheticDrawBook();
  const fresh = freshStore();
  const create = (value: unknown) => runDrawsOperation(fresh, 'draws.create_book', { jobId: 'job-synthetic-1', requestId: 'c', book: value }, person, { now });
  failure(create({ ...book, contingency: { label: 'Contingency', fundedCent: 1 } }), 400, 'invalid_input');
  failure(create({ ...book, lines: book.lines.map((line) => ({ ...line, markup: 10 })) }), 400, 'invalid_input');
  failure(create({ ...book, extra: true }), 400, 'invalid_input');
  assert.equal(fresh.read('job-synthetic-1'), null);
});

test('job and request ids named like Object members (constructor, toString) are ordinary ids', () => {
  const store = freshStore();
  failure(runDrawsOperation(store, 'draws.get_book', { jobId: 'constructor' }, person, { now }), 404, 'unknown_job');
  failure(runDrawsOperation(store, 'draws.create_draft', { jobId: 'constructor', requestId: 'r1', baseRevision: 1, drawId: 'd1' }, person, { now }), 404, 'unknown_job');
  ok(runDrawsOperation(store, 'draws.create_book', { jobId: 'constructor', requestId: 'constructor', book: { ...syntheticDrawBook(), jobId: 'constructor' } }, person, { now }));
  const draft = ok(runDrawsOperation(store, 'draws.create_draft', { jobId: 'constructor', requestId: 'hasOwnProperty', baseRevision: 1, drawId: 'd1' }, person, { now }));
  assert.equal(draft.replayed, false);
  assert.equal(draft.revision, 2);
  // Another job using constructor as a request id is not a false reuse either.
  ok(runDrawsOperation(store, 'draws.create_book', { jobId: 'job-synthetic-1', requestId: 'toString', book: syntheticDrawBook() }, person, { now }));
  const second = ok(runDrawsOperation(store, 'draws.create_draft', { jobId: 'job-synthetic-1', requestId: 'constructor', baseRevision: 1, drawId: 'd1' }, person, { now }));
  assert.equal(second.replayed, false);
  const reopened = createDrawsStore(store.directory);
  assert.equal(reopened.read('constructor')?.revision, 2);
  assert.equal(reopened.read('valueOf'), null);
});

test('issue takes the business issue date and freezes it in the packet; Contingency cost codes are capped like bill cost codes', () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  ok(write(store, 'draws.fund_contingency', { fundedCents: 500_000 }));
  const row = (rowId: string, costCode: string) => ({ rowId, taxable: true, description: 'Extra blocking', amountCents: 1_000, attributedLineId: null, costCode });
  failure(write(store, 'draws.add_contingency_row', { drawId: 'd1', row: row('c1', 'X'.repeat(81)) }), 422, 'cost_code_invalid');
  ok(write(store, 'draws.add_contingency_row', { drawId: 'd1', row: row('c1', 'X'.repeat(80)) }));
  failure(write(store, 'draws.issue_draw', { drawId: 'd1', issueDate: '30-11-2026' }), 400, 'invalid_input');
  failure(write(store, 'draws.issue_draw', { drawId: 'd1', issueDate: '2026-12-09' }), 422, 'issue_date_invalid');
  // The server's clock reads 12:00 UTC on November 30; a person west of UTC may still be on the 29th.
  const issued = ok(write(store, 'draws.issue_draw', { drawId: 'd1', issueDate: '2026-11-29' }));
  const data = issued.data as { issueDate: string; issuedAt: string; snapshot: DrawPacketSnapshot };
  assert.equal(data.issuedAt, now());
  assert.equal(data.issueDate, '2026-11-29');
  assert.equal(data.snapshot.issueDate, '2026-11-29');
  assert.match(JSON.stringify(ok(call(store, 'draws.reprint_packet', { drawId: 'd1' }))), /"issueDate":"2026-11-29"/, 'the reprint shows the frozen date');
  const schema = drawsOperations.find((operation) => operation.name === 'draws.issue_draw')?.input;
  assert.deepEqual(schema?.required, ['jobId', 'baseRevision', 'requestId', 'drawId'], 'the issue date is optional');
});

test('the Draws store answers writes like the shared job store: accepted, conflict or rejected, saving nothing on a refusal', () => {
  const store = freshStore();
  const meta = { actor: agent, operation: 'synthetic.write', at: now() };
  const book = syntheticDrawBook();
  const created = store.create('job-synthetic-1', { requestId: 'c1', contentHash: 'h1', meta }, () => ({ book, data: null }));
  assert.equal(created.status, 'accepted');
  assert.deepEqual(store.create('job-synthetic-1', { requestId: 'c1', contentHash: 'h1', meta }, () => assert.fail('a replay runs no change')), { ...created, replayed: true });
  assert.deepEqual(store.create('job-synthetic-1', { requestId: 'c2', contentHash: 'h2', meta }, () => assert.fail('no second book')), { status: 'rejected', reason: 'book_exists' });
  assert.deepEqual(store.create('job-synthetic-1', { requestId: 'c1', contentHash: 'other', meta }, () => assert.fail('a reused request runs no change')), {
    status: 'rejected',
    reason: 'request_id_reused',
  });
  const renamed = { ...book, jobLabel: 'Synthetic renamed job' };
  assert.deepEqual(store.apply('job-synthetic-1', { requestId: 'a1', contentHash: 'h3', meta, baseRevision: 0 }, () => assert.fail('stale writes run no change')), {
    status: 'conflict',
    serverRevision: 1,
  });
  assert.deepEqual(store.apply('job-synthetic-9', { requestId: 'a1', contentHash: 'h3', meta, baseRevision: 1 }, () => assert.fail('no book')), { status: 'rejected', reason: 'unknown_job' });
  assert.throws(() => store.apply('job-synthetic-1', { requestId: 'a1', contentHash: 'h3', meta, baseRevision: 1 }, () => { throw new Error('refused by a rule'); }), /refused by a rule/);
  assert.equal(store.read('job-synthetic-1')?.revision, 1, 'the refused change saved nothing');
  const applied = store.apply('job-synthetic-1', { requestId: 'a1', contentHash: 'h3', meta, baseRevision: 1 }, (current) => ({ book: { ...current, jobLabel: renamed.jobLabel }, data: { note: 'kept for replay' } }));
  assert.equal(applied.status === 'accepted' && applied.revision, 2);
  assert.deepEqual(applied.status === 'accepted' && applied.entry, { requestId: 'a1', operation: 'synthetic.write', revision: 2, actor: agent, at: now() }, 'the writer is recorded');
  assert.equal(store.readRevision('job-synthetic-1', 1)?.book.jobLabel, book.jobLabel, 'revision 1 keeps its book');
  assert.equal(store.readRevision('job-synthetic-1', 2)?.book.jobLabel, renamed.jobLabel);
  assert.equal(store.readRevision('job-synthetic-1', 3), null);
});

test('drawsCommandChange is the one Draws rule path: it refuses the same 1-cent breach a catalog write refuses', () => {
  const store = seeded();
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  const saved = store.read('job-synthetic-1')?.book as DrawBook;
  const line = saved.lines[0];
  assert.ok(line);
  const context = { store, actor: person, now };
  const overLimit = { drawId: 'd1', lineId: line.lineId, currentCents: line.approvedCents + 1 };
  assert.throws(() => drawsCommandChange('set_line_amount', saved, overLimit, context));
  const refused = write(store, 'draws.set_line_amount', overLimit);
  assert.equal(refused.ok, false, 'the catalog write refuses it too');
  assert.equal(store.read('job-synthetic-1')?.revision, 2, 'and saves nothing');
  const atLimit = drawsCommandChange('set_line_amount', saved, { ...overLimit, currentCents: line.approvedCents }, context);
  assert.equal(atLimit.book.draws[0]?.entries.find((entry) => entry.lineId === line.lineId)?.currentCents, line.approvedCents, 'billing the full approved amount is allowed');
  assert.equal(store.read('job-synthetic-1')?.revision, 2, 'the rule path alone saves nothing');
});

test('estimate.accept builds the Draw book from the estimate; a Prospect job has no Draws, and an unpriced estimate is not accepted', () => {
  const directory = mkdtempSync(join(tmpdir(), 'draws-accept-'));
  directories.push(directory);
  const jobs = createJobStore(directory);
  const run = (name: string, input: Record<string, unknown>) => runOperation(jobs, name, input, agent, now);
  const jobId = 'SYN-JOB-ACCEPT';
  ok(run('job.create', { jobId, customerName: 'Sample Customer', siteLabel: '1 Synthetic Way' }));
  // No estimate yet: nothing to accept, and no Draws.
  failure(run('estimate.accept', { jobId, requestId: 'a0' }), 409, 'estimate_incomplete');
  failure(run('draws.get_book', { jobId }), 409, 'estimate_not_accepted');
  ok(run('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }));
  const rows = (ok(run('estimate.read', { jobId })) as unknown as { rows: Array<{ kind: string; lineId: string; projection: { quantityStatus: string; chargeBeforeTaxCents: number | null } }> }).rows;
  const missing = rows.filter((row) => row.kind === 'line' && row.projection.quantityStatus === 'missing');
  assert.ok(missing.length > 0, 'the template leaves quantities to enter');
  let revision = ok(run('estimate.set_tax_rate', { jobId, baseRevision: 2, requestId: 'estimate-tax', taxRateBps: 0 })).revision;
  // A missing quantity is never billed as $0: the estimate is refused until every line has an amount.
  const incomplete = failure(run('estimate.accept', { jobId, requestId: 'a1' }), 409, 'estimate_incomplete');
  assert.deepEqual(incomplete.details?.lineIds, missing.map((row) => row.lineId));
  for (const row of missing) revision = ok(run('estimate.set_quantity', { jobId, baseRevision: revision, requestId: `q-${row.lineId}`, lineId: row.lineId, quantity: 3 })).revision;
  const priced = (ok(run('estimate.read', { jobId })) as unknown as { rows: typeof rows }).rows.filter((row) => row.kind === 'line');
  failure(run('estimate.accept', { jobId, requestId: 'a2', contingencyCents: -1 }), 400, 'invalid_input');
  const accepted = ok(run('estimate.accept', { jobId, requestId: 'a2', contingencyCents: 250_000 }));
  assert.equal(accepted.revision, 1);
  assert.deepEqual(accepted.book.lines.map((line) => [line.lineId, line.approvedCents, line.manualCostCents]), priced.map((row) => [row.lineId, row.projection.chargeBeforeTaxCents, null]));
  assert.equal(accepted.book.contingency.fundedCents, 250_000);
  assert.deepEqual(accepted.book.customerLabel, 'Sample Customer');
  // The book keeps its own approved amounts: a later estimate edit does not move a billing limit.
  const first = priced[0]!;
  failure(run('estimate.set_quantity', { jobId, baseRevision: revision, requestId: 'q-locked', lineId: first.lineId, quantity: 99 }), 409, 'estimate_locked');
  ok(run('estimate.unlock', { jobId, baseRevision: accepted.revision, requestId: 'unlock', reason: 'Synthetic scope correction' }));
  ok(run('estimate.set_quantity', { jobId, baseRevision: revision, requestId: 'q-later', lineId: first.lineId, quantity: 99 }));
  const book = (ok(run('draws.get_book', { jobId })).data as { book: DrawBook }).book;
  assert.equal(book.lines[0]?.approvedCents, first.projection.chargeBeforeTaxCents);
  const drawOnlyLine = { ...book.lines[0]!, lineId: 'extra-draw-row', categoryId: 'change-orders', approvedCents: 7500 };
  const extra = drawsStoreFor(jobs).apply(jobId, {
    baseRevision: 2, requestId: 'fixture-add-row', contentHash: 'fixture', meta: { actor: agent, operation: 'fixture', at: now() },
  }, (current) => ({ book: {
    ...current,
    lines: [...current.lines, drawOnlyLine],
    categories: [...current.categories, { categoryId: 'change-orders', name: 'Change orders' }],
  }, data: null }));
  assert.equal(extra.status, 'accepted');
  failure(run('estimate.accept', { jobId, requestId: 'a3', estimateRevision: revision }), 409, 'estimate_revision_changed');
  const amended = ok(run('estimate.accept', { jobId, requestId: 'a3', estimateRevision: revision + 1 }));
  assert.deepEqual(amended.book.lines.find((line) => line.lineId === drawOnlyLine.lineId), drawOnlyLine);
  assert.deepEqual(amended.book.categories.at(-1), { categoryId: 'change-orders', name: 'Change orders' });
  assert.notEqual(amended.book.lines[0]?.approvedCents, first.projection.chargeBeforeTaxCents);
  // A job the API has never seen is unknown, not a Prospect.
  failure(run('draws.get_book', { jobId: 'SYN-JOB-NONE' }), 404, 'unknown_job');
  failure(run('estimate.accept', { jobId: 'SYN-JOB-NONE', requestId: 'x' }), 404, 'unknown_job');
});

test('estimate reacceptance adds and refreshes item facts by line ID while keeping the old Draw, bill and limits', () => {
  const store = freshStore();
  const jobs = jobStoreOf(store);
  const jobId = 'SYN-DRAW-ITEMS';
  const run = (name: string, input: Record<string, unknown> = {}) =>
    ok(runOperation(jobs, name, { jobId, ...input }, agent, now));
  run('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Sample House' });
  let estimateRevision = run('estimate.start', { baseRevision: 1, requestId: 'start' }).revision;
  const estimate = (name: string, input: Record<string, unknown>) => {
    estimateRevision = run(`estimate.${name}`, { baseRevision: estimateRevision, requestId: `estimate-${estimateRevision}`, ...input }).revision;
  };
  estimate('set_quantity', { lineId: 'exterior-doors', quantity: 3 });
  estimate('put_category', { categoryId: 'rough-carpentry', code: '0300', name: 'Structure' });
  estimate('put_item', { itemId: 'framing', code: '0310', name: 'Framing scope' });
  estimate('put_item', { itemId: 'flooring-and-doors', code: '' });
  estimate('set_tax_rate', { taxRateBps: 0 });
  const accepted = run('estimate.accept', { requestId: 'first-accept', contingencyCents: 5000 });
  assert.deepEqual(accepted.book.categories[0], { categoryId: 'rough-carpentry', name: 'Structure', code: '0300' });
  assert.deepEqual(accepted.book.lines.map(({ lineId, itemId, itemCode, itemName, costCode }) => [lineId, itemId, itemCode, itemName, costCode]), [
    ['materials', 'framing', '0310', 'Framing scope', '0310'],
    ['carpet', 'flooring-and-doors', '', 'Flooring and doors', null],
    ['exterior-doors', 'flooring-and-doors', '', 'Flooring and doors', null],
  ]);
  let revision = accepted.revision;
  const write = (name: string, input: Record<string, unknown>) => {
    const result = run(name, { baseRevision: revision, requestId: `draw-${revision}`, ...input });
    revision = result.revision;
    return result.book;
  };
  const billId = 'sample-bill';
  const drawId = 'draw-1';
  write('draws.register_bill', { source: 'synthetic_feed', bill: {
    billId, vendorLabel: 'Sample Supply', billNumber: 'SYN-001', description: 'Invoice', amountCents: 500, costCode: '0310',
  } });
  assert.deepEqual(run('draws.suggest_bill_matches', { billId }).data, [
    { lineId: 'materials', label: 'Materials', reasons: ['Cost code 0310'], score: 10 },
  ]);
  assert.equal(store.read(jobId)?.book.bills[0]?.attachedLineId, null);
  write('draws.attach_bill', { billId, lineId: 'materials' });
  write('draws.add_change_order', { changeOrder: { taxable: true, changeOrderId: 'co-1', description: 'Sample change', amountCents: 500 } });
  write('draws.approve_change_order', { changeOrderId: 'co-1', approvedBy: 'Synthetic Customer', approvedOn: '2026-11-30' });
  write('draws.create_draft', { drawId });
  write('draws.set_line_amount', { drawId, lineId: 'materials', currentCents: 100 });
  write('contract.record_signed', { signedBy: 'Synthetic Customer', signedOn: '2026-11-30' });

  // Restore the pre-item shape before issue so the saved packet has the older fingerprint and field set.
  const legacy = store.apply(jobId, {
    baseRevision: revision, requestId: 'legacy-shape', contentHash: 'legacy-shape',
    meta: { actor: agent, operation: 'fixture', at: now() },
  }, (book) => ({ data: null, book: {
    ...book,
    categories: book.categories.map(({ code, ...category }) => category),
    lines: book.lines.map(({ itemId, itemCode, itemName, ...line }) => ({ ...line, costCode: null })),
  } }));
  assert.equal(legacy.status, 'accepted');
  revision += 1;
  const issued = write('draws.issue_draw', { drawId });
  const packet = JSON.stringify(run('draws.reprint_packet', { drawId }).data);
  const old = (run('draws.get_book').data as { book: DrawBook }).book;
  assert.equal(old.categories[0]?.code, undefined);
  assert.ok(old.lines.every((line) => !('itemId' in line)));
  assert.equal(store.read(jobId)?.revision, revision, 'reads write no Draw revision');

  write('estimate.unlock', { reason: 'Synthetic label revision' });
  estimate('put_category', { categoryId: 'rough-carpentry', code: '0400', name: 'Structure revised' });
  estimate('put_item', { itemId: 'framing', code: '0410', name: 'Framing revised' });
  estimate('set_tax_rate', { taxRateBps: 825 });
  estimate('set_taxable', { lineIds: ['materials'], taxable: false });
  const amended = run('estimate.accept', { requestId: 'reaccept', estimateRevision });
  assert.deepEqual(amended.book.categories[0], { categoryId: 'rough-carpentry', name: 'Structure revised', code: '0400' });
  assert.deepEqual(amended.book.lines.map(({ lineId, itemId, itemCode, itemName, costCode }) => [lineId, itemId, itemCode, itemName, costCode]), [
    ['materials', 'framing', '0410', 'Framing revised', '0410'],
    ['carpet', 'flooring-and-doors', '', 'Flooring and doors', null],
    ['exterior-doors', 'flooring-and-doors', '', 'Flooring and doors', null],
    ['co-1', undefined, undefined, undefined, null],
  ]);
  assert.equal(amended.book.taxRateBps, 825);
  const expected = issued.lines.map(({ costCode, ...line }) => {
    if (line.lineId === 'materials') return { ...line, taxable: false };
    if (line.lineId === 'exterior-doors') return { ...line, approvedCents: 160_751 };
    return line;
  });
  assert.deepEqual(amended.book.lines.map(({ itemId, itemCode, itemName, costCode, ...line }) => line), expected);
  for (const key of ['draws', 'bills', 'contingency', 'changeOrders'] as const) {
    assert.equal(JSON.stringify(amended.book[key]), JSON.stringify(issued[key]), key);
  }
  assert.equal(JSON.stringify(run('draws.reprint_packet', { drawId }).data), packet);
});

for (const amendment of ['reprice', 'remove'] as const) {
  test(`estimate reacceptance refuses to ${amendment} an unbilled line with a release and preserves its kept paper`, () => {
    const store = freshStore();
    const jobs = jobStoreOf(store);
    const jobId = 'job-synthetic-1';
    const template = templates[0]!;
    const lineId = 'exterior-doors';
    const drawId = 'chosen-draft';
    jobs.createJob(jobId, {
      jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '1 Synthetic Way', templateId: template.id,
      draft: { ...setQuantity(deriveDraft(template, jobId), lineId, 3), taxRateBps: 0 }, documents: [],
    });
    const accepted = ok(call(store, 'estimate.accept', { requestId: 'accepted', estimateRevision: 1 }));
    const paper = store.read(jobId)?.book.acceptedPackets?.[0]?.proposalPaper;
    assert.ok(paper);
    const files = paperStore(store.directory);
    const originalPaper = files.read(paper.sha256);
    const cents = accepted.book.lines.find((line) => line.lineId === lineId)!.approvedCents;
    assert.ok(cents > 0);
    const draft = ok(write(store, 'draws.create_draft', { drawId }));
    ok(write(store, 'draws.finish_line', { drawId, lineId, confirmedCents: cents, confirmedRevision: draft.revision }));
    // This zero-billing draft can be deleted. The release is now the only use of the line.
    ok(write(store, 'draws.remove_draft', { drawId }));
    const unlocked = ok(write(store, 'estimate.unlock', { reason: 'Synthetic scope amendment' }));
    assert.deepEqual(unlocked.book.draws, []);
    assert.equal(unlocked.book.lineFinishMovements?.[0]?.cents, cents);
    const command = amendment === 'reprice' ? 'estimate.set_quantity' : 'estimate.remove_line';
    const edited = ok(call(store, command, {
      lineId, baseRevision: 1, requestId: 'amend', ...(amendment === 'reprice' ? { quantity: 4 } : {}),
    }));
    const before = store.read(jobId);
    const refusal = failure(call(store, 'estimate.accept', { requestId: 'reaccept', estimateRevision: edited.revision }),
      409, 'estimate_line_in_use');
    assert.match(refusal.message, /Reopen .* before changing its accepted amount or tax/);
    assert.deepEqual(refusal.details, { lineId });
    assert.deepEqual(store.read(jobId), before);
    assert.deepEqual(files.read(paper.sha256), originalPaper);
  });
}

test('Cost-Plus job and row pricing are fixed when an estimate is reaccepted', () => {
  const store = freshStore();
  const jobs = jobStoreOf(store);
  const jobId = 'job-synthetic-1';
  const template = templates[0]!;
  const draft = { ...setQuantity(deriveDraft(template, jobId), 'exterior-doors', 3), taxRateBps: 0 };
  const snapshot = {
    jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '1 Synthetic Way', templateId: template.id,
    draft, documents: [],
  };
  jobs.createJob(jobId, snapshot);
  const run = (name: string, input: Record<string, unknown>) => call(store, name, input, agent);
  const accept = (requestId: string, terms: Record<string, unknown> = {}) => run('estimate.accept', { requestId, ...terms });
  failure(accept('wrong-job', { pricing: 'cost_plus', costPlus: { lineIds: ['materials'] } }), 400, 'invalid_input');
  failure(accept('wrong-id', { costPlus: { lineIds: ['absent'] } }), 404, 'unknown_line');
  failure(accept('wrong-list', { costPlus: { lineIds: ['materials', 1] } }), 400, 'invalid_input');
  const accepted = ok(accept('accept', { costPlus: { lineIds: ['materials'] } }));
  assert.equal(store.read(jobId)?.book.pricing, 'fixed_price');
  assert.equal(store.read(jobId)?.book.lines[0]?.pricing, 'cost_plus');
  assert.deepEqual(jobs.readJob(jobId)?.snapshot, snapshot);
  const recorded = ok(run('draws.set_manual_cost', { baseRevision: accepted.revision, requestId: 'first-cost', lineId: 'materials', manualCostCents: 1002 }));
  ok(run('estimate.unlock', { baseRevision: recorded.revision, requestId: 'unlock', reason: 'Synthetic amendment' }));
  failure(accept('switch-job', { pricing: 'cost_plus' }), 409, 'estimate_pricing_fixed');
  failure(accept('switch-row', { costPlus: { lineIds: ['carpet'] } }), 409, 'estimate_pricing_fixed');
  const amendment = structuredClone(snapshot);
  amendment.draft.lines.find((line) => line.lineId === 'materials')!.markupBps = 2000;
  const updated = jobs.submit(jobId, {
    baseRevision: 1, opId: 'amend', snapshot: amendment,
  }, { actor: agent, operation: 'synthetic.amend', at: now() });
  assert.equal(updated.status, 'accepted');
  const reaccepted = ok(accept('reaccept'));
  const material = reaccepted.book.lines.find((line) => line.lineId === 'materials');
  assert.equal(reaccepted.book.pricing, 'fixed_price');
  assert.equal(material?.pricing, 'cost_plus');
  assert.equal(material?.markupBps, 2000);
  const originalPrice = { markupBps: 1000, grossCents: 1102, taxable: true, taxRateBps: 0 };
  assert.deepEqual(material?.manualCostEntries, [{ costCents: 1002, price: originalPrice }]);
  const increased = ok(run('draws.set_manual_cost', { baseRevision: reaccepted.revision, requestId: 'second-cost', lineId: 'materials', manualCostCents: 2232 }));
  assert.deepEqual(increased.book.lines.find((line) => line.lineId === 'materials')?.manualCostEntries, [
    { costCents: 1002, price: originalPrice },
    { costCents: 1230, price: { markupBps: 2000, grossCents: 1476, taxable: true, taxRateBps: 0 } },
  ]);
  const bill = ok(run('draws.register_bill', { baseRevision: increased.revision, requestId: 'new-bill', source: 'manual_upload',
    bill: { billId: 'after-amendment', vendorLabel: 'Synthetic Vendor', billNumber: 'TEST-1', amountCents: 1230, description: '' } }));
  const attached = ok(run('draws.attach_bill', { baseRevision: bill.revision, requestId: 'attach-new', billId: 'after-amendment', lineId: 'materials' }));
  assert.deepEqual(attached.book.bills[0]?.costPlusPrice?.price, { markupBps: 2000, grossCents: 1476, taxable: true, taxRateBps: 0 });
  assert.equal(reaccepted.book.lines.find((line) => line.lineId === 'carpet')?.pricing, 'fixed_price');
});

test('a Draw book saved before pricing reads as fixed-price throughout', () => {
  const store = freshStore();
  const book = syntheticDrawBook();
  const saved = store.create(book.jobId, {
    requestId: 'legacy-book', contentHash: 'legacy-book', meta: { actor: agent, operation: 'fixture', at: now() },
  }, () => ({ book, data: null }));
  assert.equal(saved.status, 'accepted');
  const read = (ok(call(store, 'draws.get_book', {})).data as { book: DrawBook }).book;
  assert.equal(read.pricing, 'fixed_price');
  assert.ok(read.lines.every((line) => line.pricing === 'fixed_price'));
  assert.deepEqual(store.read(book.jobId)?.book, book);
});

test('both catalog reads project a legacy Cost-Plus price and only the next save persists it', () => {
  const store = freshStore();
  const book = syntheticDrawBook(825);
  const { jobId } = book;
  const { lineId } = book.lines[0]!;
  book.lines[0]!.pricing = 'cost_plus';
  book.lines[0]!.manualCostCents = 1002;
  book.draws.push({ drawId: 'legacy', status: 'draft', issue: null, entries: [{ lineId, currentCents: 1302, percentCompleteBps: null }], contingencyRows: [] });
  const path = join(store.directory, 'draws.json');
  const stored = { schema: 'draws-store/v1', jobs: { [jobId]: { book, revision: 1, history: [], journal: {}, snapshots: { 1: book } } } };
  writeFileSync(path, JSON.stringify(stored));
  const before = readFileSync(path, 'utf8');
  const price = { grossCents: 1302, markupBps: 2000, taxable: true, taxRateBps: 825 };
  const entries = [{ lineId, costCents: 1002, source: 'manual', price }];
  const readBook = () => ok(call(store, 'draws.get_book', {})).data as { book: DrawBook; costEntries: unknown };
  const readDraw = () => ok(call(store, 'draws.get_draw', { drawId: 'legacy' })).data as { costEntries: unknown; invoiceLines: unknown; helperRows: DrawHelperRow[] };
  assert.deepEqual(readBook().costEntries, entries);
  assert.deepEqual(readDraw().costEntries, entries);
  assert.deepEqual(readDraw().invoiceLines, [{ lineId, description: 'Foundation', amountCents: 1203, taxable: true }]);
  assert.equal(readFileSync(path, 'utf8'), before);

  ok(write(store, 'draws.rename_line', { lineId, label: 'Synthetic foundation' }));
  assert.deepEqual(store.read(jobId)?.book.lines[0]?.manualCostEntries, [{ costCents: 1002, price }]);
  assert.equal(store.readRevision(jobId, 1)?.book.lines[0]?.manualCostEntries, undefined);
  assert.deepEqual(readDraw().costEntries, entries);

  ok(write(store, 'draws.set_manual_cost', { lineId, manualCostCents: 2232 }));
  const increasedEntries = [...entries, { lineId, source: 'manual', costCents: 1230, price: { ...price, grossCents: 1598 } }];
  assert.deepEqual(readBook().costEntries, increasedEntries);
  assert.deepEqual(readDraw().costEntries, increasedEntries);
  assert.equal(readBook().book.lines[0]?.manualCostCents, 2232);
  assert.equal(readDraw().helperRows[0]?.manualCostCents, 2232);
});

/* ------------------------------------------------------------------ Draw invoices (Billing slice B) */

/** A Billing operation through the same catalog, beside the Draws store's job store. */
function billing(store: DrawsStore, name: string, input: Record<string, unknown>, actor: Actor = person): DrawsOperationAnswer {
  return runOperation(jobStoreOf(store), name, input, actor, now, () => '2026-11-30');
}

type InvoiceAnswer = { invoiceId: string; number: string | null; status: string };
type Face = { number: string; kind: string; lines: { lineId: string; description: string; amountCents: number }[]; subtotalCents: number; taxCents: number; totalCents: number; billTo: { customerId: string | null; name: string }; replacesNumber: string | null; drawNumber?: number; packet?: DrawPacketSnapshot };
type Reprint = { invoiceId: string; number: string; status: string; face: Face; digest: string; replacedByNumber: string | null };

function invoiceOf(answer: DrawsOperationAnswer): InvoiceAnswer {
  return (ok(answer) as unknown as { invoice: InvoiceAnswer }).invoice;
}

function reprint(store: DrawsStore, invoiceId: string): Reprint {
  return ok(billing(store, 'billing.reprint_invoice', { invoiceId })) as unknown as Reprint;
}

function invoiceRevision(store: DrawsStore, invoiceId: string): number {
  return (ok(billing(store, 'billing.get_invoice', { invoiceId })) as unknown as { invoice: { revision: number } }).invoice.revision;
}

function voidInvoice(store: DrawsStore, invoiceId: string, requestId: string) {
  return billing(store, 'billing.void_invoice', { invoiceId, baseRevision: invoiceRevision(store, invoiceId), requestId, reason: 'Synthetic correction' });
}

test('unconditional-only wording allows progress issue without a waiver; conditional wording enables the requirement', () => {
  const store = seeded();
  const billingStore = billingStoreFor(jobStoreOf(store));
  for (const drawId of ['progress', 'final']) {
    ok(write(store, 'draws.create_draft', { drawId }));
    ok(write(store, 'draws.set_line_amount', { drawId, lineId: 'ln-foundation', currentCents: 100 }));
  }
  const unconditional = ok(billing(store, 'documents.load_wording', { baseRevision: 1, requestId: 'unconditional-only',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: { 'waiver.unconditional_progress': { body: 'Synthetic unconditional.' } } },
  })) as unknown as { data: { waiverEnabled: boolean; waiverOnEveryDraw: boolean } };
  assert.equal(unconditional.data.waiverEnabled, false);
  assert.equal(unconditional.data.waiverOnEveryDraw, false);
  const progress = invoiceOf(write(store, 'draws.issue_draw', { drawId: 'progress' }));
  assert.equal(progress.number, 'INV-0001');
  assert.equal('waiver' in reprint(store, progress.invoiceId).face, false);
  const beforeMark = store.read('job-synthetic-1')?.revision;
  failure(write(store, 'draws.mark_draw_final', { drawId: 'final', final: 'true' }), 400, 'invalid_input');
  assert.equal(store.read('job-synthetic-1')?.revision, beforeMark);
  ok(write(store, 'draws.mark_draw_final', { drawId: 'final', final: true }));
  const conditional = ok(billing(store, 'documents.load_wording', { baseRevision: 2, requestId: 'progress-only',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: { 'waiver.conditional_progress': { body: 'Synthetic progress.' } } },
  })) as unknown as typeof unconditional;
  assert.equal(conditional.data.waiverEnabled, true);
  assert.equal(conditional.data.waiverOnEveryDraw, true);
  const beforeDraws = store.read('job-synthetic-1');
  const beforeBilling = billingStore.read();
  const issue = { drawId: 'final', requestId: 'final-once' };
  failure(write(store, 'draws.issue_draw', issue), 422, 'wording_not_loaded');
  assert.deepEqual(store.read('job-synthetic-1'), beforeDraws);
  assert.deepEqual(billingStore.read(), beforeBilling);
  ok(billing(store, 'documents.load_wording', { baseRevision: 3, requestId: 'final-text',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: { 'waiver.conditional_final': { body: 'Synthetic final for {amount}.' } } },
  }));
  assert.equal(invoiceOf(write(store, 'draws.issue_draw', issue)).number, 'INV-0002');
});

test('enabled progress wording refuses missing and sample papers without assigning a number, then freezes the loaded waiver', () => {
  const store = seeded();
  const billingStore = billingStoreFor(jobStoreOf(store));
  const drawId = 'wording-progress';
  ok(write(store, 'draws.create_draft', { drawId }));
  ok(write(store, 'draws.set_line_amount', { drawId, lineId: 'ln-foundation', currentCents: 100 }));
  ok(billing(store, 'documents.update_settings', { baseRevision: 1, requestId: 'switch-on', waiverOnEveryDraw: true }));
  const saved = store.read('job-synthetic-1');
  const paper = 'waiver.conditional_progress';
  const issue = { drawId, requestId: 'issue-progress', baseRevision: saved!.revision };
  const assertRefusal = (code: string) => {
    const rejected = write(store, 'draws.issue_draw', issue);
    failure(rejected, 422, code);
    if (!rejected.ok) assert.equal(rejected.error.details?.paper, paper);
    assert.deepEqual(store.read('job-synthetic-1'), saved);
    assert.equal(billingStore.read().settings.nextNumber, 1);
    assert.deepEqual(Object.keys(billingStore.read().invoices), []);
  };
  const load = (baseRevision: number, text: string, sample = false) => ok(billing(store, 'documents.load_wording', {
    baseRevision, requestId: `load-${baseRevision}`, pack: { schema: 'wording-pack/v1', source: 'Synthetic', sample,
      papers: { [paper]: { body: text, title: 'Synthetic title for {invoiceNumber}', citation: 'Synthetic citation', note: 'Synthetic note' } },
    },
  }));
  assertRefusal('wording_not_loaded');
  load(2, 'Synthetic sample only.', true);
  assertRefusal('wording_is_sample');
  load(3, 'Synthetic waiver paragraph for {amount}.');
  const invoice = invoiceOf(write(store, 'draws.issue_draw', issue));
  assert.equal(invoice.number, 'INV-0001');
  const frozen = reprint(store, invoice.invoiceId);
  const waiver = (frozen.face as Face & { waiver: { title: string; body: string; amountCents: number } }).waiver;
  assert.equal(waiver.title, 'Synthetic title for INV-0001');
  assert.equal(waiver.body, 'Synthetic waiver paragraph for $1.00.');
  assert.equal(waiver.amountCents, 100);
  assert.equal(frozen.digest.length, 64);
  load(4, 'Synthetic replacement paragraph.');
  assert.deepEqual(reprint(store, invoice.invoiceId), frozen);
  ok(billing(store, 'documents.remove_wording', { baseRevision: 5, requestId: 'remove', paper }));
  assert.deepEqual(reprint(store, invoice.invoiceId), frozen);
  assert.equal(invoiceOf(write(store, 'draws.issue_draw', issue)).number, invoice.number);
});

test('reaccept protects a billed line after its invoice is voided and its reopened Draw is deleted', () => {
  const directory = mkdtempSync(join(tmpdir(), 'draws-accept-void-'));
  directories.push(directory);
  const jobs = createJobStore(directory);
  const store = drawsStoreFor(jobs);
  const template = templates[0]!;
  const jobId = 'SYN-VOID-REACCEPT';
  const lineId = 'materials';
  jobs.createJob(jobId, {
    jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '1 Synthetic Way', templateId: template.id,
    draft: { ...setQuantity(deriveDraft(template, jobId), 'exterior-doors', 3), taxRateBps: 0 }, documents: [],
  });
  const run = (name: string, input: Record<string, unknown>) =>
    runOperation(jobs, name, { jobId, ...input }, agent, now, () => '2026-11-30');
  const accepted = ok(run('estimate.accept', { requestId: 'accept' }));
  const acceptedLine = accepted.book.lines.find((line) => line.lineId === lineId)!;
  const approvedCents = acceptedLine.approvedCents;
  let baseRevision = ok(run('contract.record_signed', { baseRevision: accepted.revision, requestId: 'sign', signedBy: 'Synthetic Customer', signedOn: '2020-01-01' })).revision;
  const drawId = 'draw-1';
  const writeDraw = (op: string, input: Record<string, unknown> = {}) => {
    const answer = run(`draws.${op}`, { requestId: op, baseRevision, drawId, ...input });
    baseRevision = ok(answer).revision;
    return answer;
  };
  writeDraw('create_draft');
  writeDraw('set_line_amount', { lineId, currentCents: 100 });
  const { invoiceId } = invoiceOf(writeDraw('issue_draw'));
  const issued = reprint(store, invoiceId);
  ok(voidInvoice(store, invoiceId, 'void'));
  writeDraw('reopen_draw');
  writeDraw('remove_draft');
  assert.deepEqual((ok(run('draws.get_book', {})).data as { book: DrawBook }).book.draws, []);

  ok(run('estimate.unlock', { baseRevision, requestId: 'unlock', reason: 'Synthetic amendment' }));
  ok(run('estimate.set_quantity', { baseRevision: 1, requestId: 'amend', lineId, quantity: 99 }));
  const refused = failure(run('estimate.accept', { requestId: 'reaccept', estimateRevision: 2 }), 409, 'estimate_line_billed');
  assert.equal(refused.message, `${acceptedLine.label} already has billing. Keep its approved amount at ${formatMoney(approvedCents)} before accepting again.`);
  assert.equal(refused.code, 'estimate_line_billed');
  assert.deepEqual(refused.details, { lineId, approvedCents });
  const after = (ok(run('draws.get_book', {})).data as { book: DrawBook }).book;
  assert.equal(after.lines.find((line) => line.lineId === lineId)?.approvedCents, approvedCents);
  const voided = reprint(store, invoiceId);
  assert.equal(voided.status, 'void');
  assert.deepEqual(voided.face, issued.face);
  assert.equal(voided.digest, issued.digest);
});

/** A draft Draw ready to issue: tax 0%, and `cents` billed on the foundation line. */
function readyDraw(store: DrawsStore, drawId: string, cents: number) {
  ok(write(store, 'draws.create_draft', { drawId }));
  ok(write(store, 'draws.set_line_amount', { drawId, lineId: 'ln-foundation', currentCents: cents }));
}

function standalone(store: DrawsStore, invoiceId: string) {
  ok(billing(store, 'billing.create_invoice', { requestId: `new-${invoiceId}`, invoiceId, customerId: 'cus-a' }));
  ok(billing(store, 'billing.put_invoice_line', { invoiceId, baseRevision: 1, requestId: `line-${invoiceId}`, line: { lineId: 'l1', description: 'Synthetic work', amountCents: 10_000 } }));
  ok(billing(store, 'billing.update_invoice', { invoiceId, baseRevision: 2, requestId: `tax-${invoiceId}`, changes: { taxRateBps: 0 } }));
  return billing(store, 'billing.issue_invoice', { invoiceId, baseRevision: 3, requestId: `issue-${invoiceId}` });
}

function withCustomer(taxRateBps = 0): DrawsStore {
  const store = seeded(taxRateBps);
  ok(billing(store, 'billing.create_customer', { requestId: 'cus-a', customerId: 'cus-a', name: 'Synthetic Customer A', billingAddress: '1 Sample Road' }));
  return store;
}

test('issuing a Draw issues one numbered invoice with its packet; a replay gives the same number; one series with standalone invoices', () => {
  const store = withCustomer(825);
  assert.equal((ok(standalone(store, 'inv-s1')).data as { invoice: { number: string } }).invoice.number, 'INV-0001');
  ok(write(store, 'draws.create_draft', { drawId: 'd1' }));
  ok(write(store, 'draws.set_line_amount', { drawId: 'd1', lineId: 'ln-foundation', currentCents: 800_000 }));
  ok(write(store, 'draws.add_contingency_row', { drawId: 'd1', row: { taxable: true, rowId: 'c1', description: 'Synthetic overage', amountCents: 120_000, attributedLineId: null, costCode: null } }));
  const base = store.read('job-synthetic-1')?.revision;

  // A Bill To customer that does not exist is refused before anything is written.
  failure(call(store, 'draws.issue_draw', { requestId: 'issue-bad', baseRevision: base, drawId: 'd1', billToCustomerId: 'cus-missing' }), 404, 'unknown_customer');
  assert.equal(store.read('job-synthetic-1')?.revision, base, 'nothing was saved');

  const input = { requestId: 'issue-1', baseRevision: base, drawId: 'd1', billToCustomerId: 'cus-a' };
  const first = ok(call(store, 'draws.issue_draw', input));
  const invoice = invoiceOf(call(store, 'draws.issue_draw', input));
  assert.deepEqual(invoiceOf({ ok: true, operation: 'draws.issue_draw', result: first }), invoice);
  assert.equal(invoice.number, 'INV-0002', 'the Draw invoice takes the next number in the one series');
  assert.equal(invoice.status, 'issued');
  const data = first.data as { snapshot: DrawPacketSnapshot; invoiceId: string; billToCustomerId: string };
  assert.equal(data.invoiceId, invoice.invoiceId);
  assert.equal(data.billToCustomerId, 'cus-a');
  assert.equal(data.snapshot.invoiceNumber, undefined, 'the packet has no invoice number');

  const printed = reprint(store, invoice.invoiceId);
  assert.equal(printed.face.kind, 'draw');
  assert.deepEqual(printed.face.packet, data.snapshot, 'the frozen packet is embedded');
  assert.equal(printed.face.drawNumber, 1);
  assert.deepEqual(printed.face.lines.map((line) => [line.description, line.amountCents]), [['Foundation', 739_030], ['Synthetic overage', 110_855]]);
  assert.deepEqual([printed.face.subtotalCents, printed.face.taxCents, printed.face.totalCents], [849_885, 70_115, 920_000]);
  assert.equal(printed.face.totalCents, data.snapshot.totals.customerChargeCents);
  assert.deepEqual(printed.face.billTo, { customerId: 'cus-a', name: 'Synthetic Customer A', billingAddress: '1 Sample Road' });

  const book = ok(call(store, 'draws.get_book', {})).data as { invoices: Record<string, unknown> };
  assert.deepEqual(book.invoices.d1, { invoiceId: invoice.invoiceId, number: 'INV-0002', status: 'issued', replacedByNumber: null });
  const draw = ok(call(store, 'draws.get_draw', { drawId: 'd1' })).data as { invoice: unknown; priorInvoices: unknown[]; invoiceLines: unknown };
  assert.deepEqual(draw.invoice, book.invoices.d1);
  assert.deepEqual(draw.priorInvoices, []);
  assert.deepEqual(draw.invoiceLines, printed.face.lines);

  assert.equal((ok(standalone(store, 'inv-s2')).data as { invoice: { number: string } }).invoice.number, 'INV-0003', 'consecutive numbers across both kinds');
  const register = ok(billing(store, 'billing.list_invoices', {})) as unknown as { invoices: { number: string; kind: string }[] };
  assert.deepEqual(register.invoices.map((row) => [row.number, row.kind]), [['INV-0001', 'standalone'], ['INV-0002', 'draw'], ['INV-0003', 'standalone']]);
});

test('a Draw issued with no Bill To bills the book\'s customer label; the face lists only the charges it has', () => {
  const store = seeded();
  readyDraw(store, 'd1', 50_000);
  const invoice = invoiceOf(write(store, 'draws.issue_draw', { drawId: 'd1' }));
  const face = reprint(store, invoice.invoiceId).face;
  assert.deepEqual(face.billTo, { customerId: null, name: 'Sample Customer', billingAddress: '' });
  assert.deepEqual(face.lines.map((line) => line.lineId), ['ln-foundation'], 'a zero Contingency row is left out');
});

test('no second invoice for a Draw: a second issue is refused, a replay adds nothing, and the store refuses a second live invoice', () => {
  const store = withCustomer();
  readyDraw(store, 'd1', 10_000);
  const base = store.read('job-synthetic-1')?.revision;
  const invoice = invoiceOf(call(store, 'draws.issue_draw', { requestId: 'issue-1', baseRevision: base, drawId: 'd1' }));
  invoiceOf(call(store, 'draws.issue_draw', { requestId: 'issue-1', baseRevision: base, drawId: 'd1' }));
  failure(write(store, 'draws.issue_draw', { drawId: 'd1' }), 409, 'draw_already_issued');
  const draws = ok(billing(store, 'billing.list_invoices', { kind: 'draw' })) as unknown as { invoices: unknown[] };
  assert.equal(draws.invoices.length, 1);

  // Even if a Draw record somehow carried a second invoice ID, Billing refuses a second invoice that is not void.
  const book = structuredClone(store.read('job-synthetic-1')!.book);
  book.draws[0]!.issue!.invoiceId = 'inv-other';
  assert.throws(() => issueDrawInvoice(billingStoreFor(jobStoreOf(store)), book, 'd1', now()), (error: unknown) => error instanceof OperationFailure && error.code === 'draw_invoice_exists');
  assert.equal(reprint(store, invoice.invoiceId).status, 'issued');
  assert.equal((ok(billing(store, 'billing.list_invoices', { kind: 'draw' })) as unknown as { invoices: unknown[] }).invoices.length, 1);

  // A Draw invoice is corrected through its Draw, not as a standalone replacement.
  ok(voidInvoice(store, invoice.invoiceId, 'void-1'));
  const refused = billing(store, 'billing.create_invoice', { requestId: 'fix-draw', replacesInvoiceId: invoice.invoiceId });
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.equal(refused.error.code, 'draw_invoice_not_replaceable');
    assert.match(refused.error.message, /reopen/i);
    assert.equal(httpStatus(refused), 409);
  }
});

test('a Draw issued with its invoice write lost is finished by a retry of the same request and by the start-up catch-up', () => {
  const store = withCustomer();
  readyDraw(store, 'd1', 10_000);
  const base = store.read('job-synthetic-1')!.revision;
  const unblock = blockBillingStage(); // the next Billing save fails, as if the process stopped between the two writes
  const lost = failure(call(store, 'draws.issue_draw', { requestId: 'lost-1', baseRevision: base, drawId: 'd1' }), 503, 'draw_invoice_not_saved');
  assert.match(lost.message, /same request/);
  assert.equal(store.read('job-synthetic-1')?.book.draws[0]?.status, 'issued', 'the Draw is issued');
  const pending = ok(call(store, 'draws.get_book', {})).data as { invoices: Record<string, { status: string; number: string | null }> };
  assert.deepEqual([pending.invoices.d1?.status, pending.invoices.d1?.number], ['missing', null]);
  unblock();
  const retried = ok(call(store, 'draws.issue_draw', { requestId: 'lost-1', baseRevision: base, drawId: 'd1' }));
  assert.equal(retried.replayed, true);
  assert.equal(invoiceOf({ ok: true, operation: 'draws.issue_draw', result: retried }).number, 'INV-0001');

  readyDraw(store, 'd2', 10_000);
  const unblockAgain = blockBillingStage();
  const base2 = store.read('job-synthetic-1')!.revision;
  failure(call(store, 'draws.issue_draw', { requestId: 'lost-2', baseRevision: base2, drawId: 'd2' }), 503, 'draw_invoice_not_saved');
  unblockAgain();
  const caughtUp = catchUpDrawInvoices(billingStoreFor(jobStoreOf(store)), store, now());
  assert.deepEqual(caughtUp.issued.map((item) => [item.drawId, item.number]), [['d2', 'INV-0002']]);
  assert.deepEqual(caughtUp.failed, []);
  assert.deepEqual(catchUpDrawInvoices(billingStoreFor(jobStoreOf(store)), store, now()).issued, [], 'a second run finds nothing to do');
  assert.equal(invoiceOf(call(store, 'draws.issue_draw', { requestId: 'lost-2', baseRevision: base2, drawId: 'd2' })).number, 'INV-0002', 'the retry finds the same invoice');
});

test('void then reopen, fix and reissue: same Draw number, new invoice number, links both ways; reopen and void rules', () => {
  const store = withCustomer();
  readyDraw(store, 'd1', 100_000);
  const first = invoiceOf(write(store, 'draws.issue_draw', { drawId: 'd1', billToCustomerId: 'cus-a' }));
  failure(write(store, 'draws.reopen_draw', { drawId: 'd1' }), 409, 'invoice_not_void');
  failure(write(store, 'draws.reopen_draw', { drawId: 'nope' }), 404, 'unknown_draw');
  ok(voidInvoice(store, first.invoiceId, 'void-d1'));
  failure(voidInvoice(store, first.invoiceId, 'void-d1-again'), 409, 'invoice_already_void');

  // Voiding changes only the invoice: Draw 2 can still be issued, and then Draw 1 can no longer be reopened.
  readyDraw(store, 'd2', 100_000);
  ok(write(store, 'draws.add_contingency_row', { drawId: 'd2', row: { taxable: true, rowId: 'c1', description: 'Synthetic overage', amountCents: 10_000, attributedLineId: null, costCode: null } }));
  const second = invoiceOf(write(store, 'draws.issue_draw', { drawId: 'd2', billToCustomerId: 'cus-a' }));
  assert.equal(second.number, 'INV-0002');
  const later = failure(write(store, 'draws.reopen_draw', { drawId: 'd1' }), 409, 'later_draw_issued');
  assert.equal(later.details?.laterDrawId, 'd2');

  // A third Draw makes Draw 2 an earlier one: its invoice cannot be voided until Draw 3 is unwound.
  readyDraw(store, 'd3', 10_000);
  const third = invoiceOf(write(store, 'draws.issue_draw', { drawId: 'd3' }));
  const blocked = failure(voidInvoice(store, second.invoiceId, 'void-d2-early'), 409, 'later_draw_issued');
  assert.match(blocked.message, /Draw 3/);
  ok(voidInvoice(store, third.invoiceId, 'void-d3'));
  ok(write(store, 'draws.reopen_draw', { drawId: 'd3' }));
  ok(write(store, 'draws.remove_draft', { drawId: 'd3' }));
  assert.equal(reprint(store, third.invoiceId).status, 'void', 'a deleted reopened draft leaves its void invoice on record');

  const voidedFace = reprint(store, second.invoiceId).face;
  const ledgerBefore = (ok(call(store, 'draws.get_book', {})).data as { contingency: { issuedCents: number; reservedDraftCents: number } }).contingency;
  ok(voidInvoice(store, second.invoiceId, 'void-d2'));
  const reopened = ok(write(store, 'draws.reopen_draw', { drawId: 'd2' }));
  const draft = reopened.book.draws.find((draw) => draw.drawId === 'd2')!;
  assert.equal(draft.status, 'draft');
  assert.equal(reopened.book.taxRateBps, 0, 'the accepted tax rate is kept');
  assert.equal(draft.entries.find((entry) => entry.lineId === 'ln-foundation')?.currentCents, 100_000, 'amounts are kept');
  assert.equal(draft.contingencyRows.length, 1, 'Contingency rows are kept');
  assert.deepEqual(draft.priorIssues?.map((prior) => [prior.invoiceId, prior.drawNumber]), [[second.invoiceId, 2]]);
  const ledgerAfter = (ok(call(store, 'draws.get_book', {})).data as { contingency: { issuedCents: number; reservedDraftCents: number } }).contingency;
  assert.equal(ledgerAfter.issuedCents, ledgerBefore.issuedCents - 10_000, 'its Contingency is no longer issued');
  assert.equal(ledgerAfter.reservedDraftCents, ledgerBefore.reservedDraftCents + 10_000, 'and is held by drafts again');

  // While the reopened Draw is a draft, no other Draw on the job can be issued.
  readyDraw(store, 'd4', 10_000);
  const view = ok(call(store, 'draws.get_draw', { drawId: 'd4' })).data as { blockers: string[] };
  assert.ok(view.blockers.includes('reopened_draw_open'));
  failure(write(store, 'draws.issue_draw', { drawId: 'd4' }), 422, 'reopened_draw_open');
  assert.deepEqual((ok(call(store, 'draws.get_draw', { drawId: 'd2' })).data as { blockers: string[] }).blockers, []);

  // Fix and issue again.
  ok(write(store, 'draws.set_line_amount', { drawId: 'd2', lineId: 'ln-foundation', currentCents: 90_000 }));
  const reissue = ok(write(store, 'draws.issue_draw', { drawId: 'd2', billToCustomerId: 'cus-a' }));
  assert.equal((reissue.data as { drawNumber: number }).drawNumber, 2, 'the Draw keeps its number');
  const replacement = invoiceOf({ ok: true, operation: 'draws.issue_draw', result: reissue });
  assert.equal(replacement.number, 'INV-0004', 'a new number; the void numbers are never reused');
  const newFace = reprint(store, replacement.invoiceId).face;
  assert.equal(newFace.replacesNumber, 'INV-0002');
  assert.equal(newFace.totalCents, 100_000);
  const old = reprint(store, second.invoiceId);
  assert.deepEqual([old.status, old.replacedByNumber], ['void', 'INV-0004']);
  assert.deepEqual(old.face, voidedFace, 'the void invoice reprints unchanged apart from its status');
  const replacementView = ok(billing(store, 'billing.get_invoice', { invoiceId: replacement.invoiceId })) as unknown as { invoice: { replacesInvoiceId: string }; replacesNumber: string };
  assert.deepEqual([replacementView.invoice.replacesInvoiceId, replacementView.replacesNumber], [second.invoiceId, 'INV-0002']);
  const book = ok(call(store, 'draws.get_book', {})).data as { invoices: Record<string, { number: string; status: string; replacedByNumber: string | null }> };
  assert.deepEqual(book.invoices.d2, { invoiceId: replacement.invoiceId, number: 'INV-0004', status: 'issued', replacedByNumber: null });
  assert.deepEqual(book.invoices.d1, { invoiceId: first.invoiceId, number: 'INV-0001', status: 'void', replacedByNumber: null });
  assert.deepEqual((ok(call(store, 'draws.get_draw', { drawId: 'd2' })).data as { priorInvoices: unknown[] }).priorInvoices, [{ invoiceId: second.invoiceId, number: 'INV-0002', status: 'void', replacedByNumber: 'INV-0004' }]);

  // Now the other Draw can be issued, as Draw 3.
  assert.equal((ok(write(store, 'draws.issue_draw', { drawId: 'd4' })).data as { drawNumber: number }).drawNumber, 3);
});

test('two reopened Draws keep their numbers: the lower one cannot be deleted while the higher is still open', () => {
  const store = withCustomer();
  readyDraw(store, 'd1', 100_000);
  const first = invoiceOf(write(store, 'draws.issue_draw', { drawId: 'd1', billToCustomerId: 'cus-a' }));
  readyDraw(store, 'd2', 50_000);
  const second = invoiceOf(write(store, 'draws.issue_draw', { drawId: 'd2', billToCustomerId: 'cus-a' }));

  // Unwind from the latest: void and reopen 2, then 1.
  ok(voidInvoice(store, second.invoiceId, 'void-2'));
  ok(write(store, 'draws.reopen_draw', { drawId: 'd2' }));
  ok(voidInvoice(store, first.invoiceId, 'void-1'));
  ok(write(store, 'draws.reopen_draw', { drawId: 'd1' }));

  // Deleting reopened Draw 1 while reopened Draw 2 is open would hand Draw 2 the number 1 on reissue.
  const refused = failure(write(store, 'draws.remove_draft', { drawId: 'd1' }), 409, 'reopened_draw_later_open');
  assert.match(refused.message, /later reopened Draw/);
  assert.equal(refused.details?.laterDrawNumber, 2);

  // Reissue 1 then 2: each keeps its number and replaces its own void invoice.
  const reissue1 = ok(write(store, 'draws.issue_draw', { drawId: 'd1', billToCustomerId: 'cus-a' }));
  assert.equal((reissue1.data as { drawNumber: number }).drawNumber, 1);
  const reissue2 = ok(write(store, 'draws.issue_draw', { drawId: 'd2', billToCustomerId: 'cus-a' }));
  assert.equal((reissue2.data as { drawNumber: number }).drawNumber, 2);
  const new1 = invoiceOf({ ok: true, operation: 'draws.issue_draw', result: reissue1 });
  const new2 = invoiceOf({ ok: true, operation: 'draws.issue_draw', result: reissue2 });
  assert.equal(reprint(store, new1.invoiceId).face.replacesNumber, first.number);
  assert.equal(reprint(store, new2.invoiceId).face.replacesNumber, second.number);
  assert.equal(reprint(store, new1.invoiceId).face.drawNumber, 1);
  assert.equal(reprint(store, new2.invoiceId).face.drawNumber, 2);
});

test('a frozen Draw invoice reprints unchanged after edits to the customer, the settings and the Draw book', () => {
  const store = withCustomer();
  readyDraw(store, 'd1', 100_000);
  const invoice = invoiceOf(write(store, 'draws.issue_draw', { drawId: 'd1', billToCustomerId: 'cus-a' }));
  const before = reprint(store, invoice.invoiceId);
  ok(billing(store, 'billing.update_customer', { customerId: 'cus-a', baseRevision: 1, requestId: 'cus-edit', changes: { name: 'Synthetic Customer Renamed', billingAddress: '2 Other Road' } }));
  ok(billing(store, 'billing.update_settings', { baseRevision: 1, requestId: 'settings-edit', prefix: 'SYN-', nextNumber: 50, business: { name: 'Sample Builder Renamed' } }));
  ok(write(store, 'draws.rename_line', { lineId: 'ln-foundation', label: 'Renamed foundation' }));
  ok(write(store, 'draws.fund_contingency', { fundedCents: 600_000 }));
  const after = reprint(store, invoice.invoiceId);
  assert.deepEqual(after.face, before.face);
  assert.equal(after.digest, before.digest);
  assert.equal(after.number, 'INV-0001');
});

test('a number text another invoice already prints is refused at issue, for a Draw and for a standalone invoice', () => {
  const store = withCustomer();
  // Prefix "INV-1" with sequence 5 prints INV-10005.
  ok(billing(store, 'billing.update_settings', { baseRevision: 1, requestId: 's1', prefix: 'INV-1', nextNumber: 5 }));
  assert.equal((ok(standalone(store, 'inv-a')).data as { invoice: { number: string } }).invoice.number, 'INV-10005');
  // Prefix "INV-" with sequence 10005 would print it again.
  ok(billing(store, 'billing.update_settings', { baseRevision: 2, requestId: 's2', prefix: 'INV-', nextNumber: 10005 }));
  readyDraw(store, 'd1', 10_000);
  const base = store.read('job-synthetic-1')!.revision;
  const refused = failure(write(store, 'draws.issue_draw', { drawId: 'd1' }), 409, 'invoice_number_taken');
  assert.match(refused.message, /INV-10005/);
  assert.equal(store.read('job-synthetic-1')?.revision, base, 'the Draw was not issued');
  const standaloneRefused = standalone(store, 'inv-b');
  assert.equal(standaloneRefused.ok, false);
  if (!standaloneRefused.ok) assert.equal(standaloneRefused.error.code, 'invoice_number_taken');
  assert.equal((ok(billing(store, 'billing.get_settings', {})) as unknown as { nextNumber: number }).nextNumber, 10005, 'nothing moved the counter');
  // Raising the next number past it issues normally.
  ok(billing(store, 'billing.update_settings', { baseRevision: 3, requestId: 's3', nextNumber: 10006 }));
  assert.equal(invoiceOf(write(store, 'draws.issue_draw', { drawId: 'd1' })).number, 'INV-10006');
});

// ---------------------------------------------------------------------------------------------------------------
// A bill file Windows still holds after the store's bounded retry

/** Count renames onto bill document paths in this store; `decide` names the code to fail with, or null. */
function heldBillDocuments(t: TestContext, store: DrawsStore, decide: () => string | null) {
  const folder = join(store.directory, 'bill-documents');
  const realRename = fs.renameSync;
  let attempts = 0;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).startsWith(folder)) {
      attempts += 1;
      const code = decide();
      if (code) throw Object.assign(new Error(`synthetic ${code} publishing a bill document`), { code, syscall: 'rename' });
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return { attempts: () => attempts };
}

function savedDraws(store: DrawsStore) {
  const bytes = readFileSync(join(store.directory, 'draws.json'));
  const record = store.read('job-synthetic-1')!;
  return { bytes, revision: record.revision, bills: record.book.bills.map((bill) => [bill.billId, bill.documentSha256 ?? null]) };
}

function assertBillBusy(answer: DrawsOperationAnswer, store: DrawsStore) {
  const error = failure(answer, 423, 'document_write_busy');
  assert.equal(error.details, undefined);
  assert.equal(error.message, 'The file could not be saved. It may be in use by another program. Try again.');
  const wire = JSON.stringify(answer);
  assert.equal(wire.includes(store.directory.replaceAll('\\', '\\\\')) || wire.includes('synthetic'), false, 'no local path or rename error');
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`a bill file held by ${code} answers 423 document_write_busy, saves nothing, then the same request commits once and replays`, (t) => {
    const store = seeded();
    const bytes = Buffer.from(`%PDF-1.4 synthetic held bill ${code}\n`);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const document = { fileName: 'held.pdf', mediaType: 'application/pdf', byteLength: bytes.length, sha256 };
    const before = savedDraws(store);
    let held = true;
    const rename = heldBillDocuments(t, store, () => (held ? code : null));
    const register = { requestId: `held-register-${code}`, baseRevision: before.revision, source: 'manual_upload',
      bill: { billId: 'held-1', vendorLabel: 'Synthetic Supply', billNumber: `H-${code}`, description: 'Held', amountCents: 1_000, documentSha256: sha256, document },
      documentBase64: bytes.toString('base64') };

    assertBillBusy(call(store, 'draws.register_bill', register), store);
    assert.equal(rename.attempts(), 5);
    // The Draw book, its revision, bills, journal and history are unchanged, and no file was published.
    assert.deepEqual(savedDraws(store), before);
    assert.equal(store.readBillDocument('job-synthetic-1', sha256), null);
    // Ordinary refusals keep their answers without a rename.
    failure(call(store, 'draws.register_bill', { ...register, requestId: 'held-stale', baseRevision: before.revision + 5 }), 409, 'stale_base_revision');
    failure(call(store, 'draws.register_bill', { ...register, requestId: 'held-mismatch', bill: { ...register.bill, documentSha256: 'a'.repeat(64) } }), 422, 'document_digest_mismatch');
    assert.equal(rename.attempts(), 5);

    held = false;
    const saved = ok(call(store, 'draws.register_bill', register));
    assert.deepEqual([saved.revision, saved.replayed], [before.revision + 1, false]);
    const replay = ok(call(store, 'draws.register_bill', register));
    assert.deepEqual([replay.revision, replay.replayed], [saved.revision, true]);
    assert.equal(rename.attempts(), 6, 'one publication for the commit, none for the replay');
    assert.deepEqual(Buffer.from(store.readBillDocument('job-synthetic-1', sha256)!), bytes);
    assert.deepEqual(savedDraws(store).bills.at(-1), ['held-1', sha256]);
  });
}

test('attaching a held bill file answers 423, keeps the bill without a file, then the same request attaches once', (t) => {
  const store = seeded();
  ok(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'attach-1', vendorLabel: 'Synthetic Supply', billNumber: 'A-1', description: 'Later file', amountCents: 2_000 } }));
  const bytes = Buffer.from('%PDF-1.4 synthetic attached bill\n');
  const before = savedDraws(store);
  let held = true;
  const rename = heldBillDocuments(t, store, () => (held ? 'EPERM' : null));
  const attach = { requestId: 'held-attach', baseRevision: before.revision, billId: 'attach-1', documentBase64: bytes.toString('base64'), document: { fileName: 'later.pdf', mediaType: 'application/pdf' } };
  assertBillBusy(call(store, 'draws.attach_bill_document', attach), store);
  assert.deepEqual(savedDraws(store), before);
  held = false;
  const saved = ok(call(store, 'draws.attach_bill_document', attach));
  assert.equal(saved.revision, before.revision + 1);
  assert.equal(ok(call(store, 'draws.attach_bill_document', attach)).replayed, true);
  assert.equal(rename.attempts(), 6);
});

test('another bill file rename error gets one attempt and keeps its own error, with nothing saved', (t) => {
  const store = seeded();
  const before = savedDraws(store);
  const rename = heldBillDocuments(t, store, () => 'EIO');
  const bytes = Buffer.from('%PDF-1.4 synthetic eio bill\n');
  assert.throws(() => write(store, 'draws.register_bill', { source: 'manual_upload',
    bill: { billId: 'eio-1', vendorLabel: 'Synthetic Supply', billNumber: 'E-1', description: '', amountCents: 1 }, documentBase64: bytes.toString('base64') }),
  (error) => (error as NodeJS.ErrnoException).code === 'EIO' && !(error instanceof OperationFailure));
  assert.equal(rename.attempts(), 1);
  assert.deepEqual(savedDraws(store), before);
});

const root = fileURLToPath(new URL('..', import.meta.url));

function runProjects(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', ...args], {
      cwd: root, env: { ...process.env, ...env }, timeout: 30_000,
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? -1 : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

test('over the local API and the projects CLI, a held bill file answers 423, then the same request attaches once', async (t) => {
  const store = seeded();
  ok(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'route-1', vendorLabel: 'Synthetic Supply', billNumber: 'R-1', description: 'Route', amountCents: 3_000 } }));
  ok(write(store, 'draws.register_bill', { source: 'manual_upload', bill: { billId: 'route-2', vendorLabel: 'Synthetic Supply', billNumber: 'R-2', description: 'Route', amountCents: 4_000 } }));
  const jobs = jobStoreOf(store);
  const server = createServer((request, response) => {
    handleApi(jobs, request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'local_api_failed' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { if (server.listening) server.close(); });
  const address = server.address();
  const api = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  // Plain node:http with no pooled agent: fetch's pooled socket can trip a libuv assertion under --test-force-exit on Windows.
  const post = (input: Record<string, unknown>) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const sent = httpRequest(`${api}/api/operations/draws.attach_bill_document`, { method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, (answer) => {
      let text = '';
      answer.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; }).on('end', () => resolve({ status: answer.statusCode ?? 0, text }));
    });
    sent.on('error', reject);
    sent.end(JSON.stringify({ input, actor: { kind: 'person' } }));
  });
  let held = true;
  const rename = heldBillDocuments(t, store, () => (held ? 'EBUSY' : null));
  const revision = store.read('job-synthetic-1')!.revision;
  const appAttach = { jobId: 'job-synthetic-1', requestId: 'app-attach', baseRevision: revision, billId: 'route-1', documentBase64: Buffer.from('%PDF-1.4 synthetic app bill\n').toString('base64') };
  const busy = await post(appAttach);
  assert.equal(busy.status, 423);
  assertBillBusy(JSON.parse(busy.text) as DrawsOperationAnswer, store);
  const env = { PROJECTS_API: api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI agent' };
  const cliAttach = ['draws.attach_bill_document', '--input', JSON.stringify({ jobId: 'job-synthetic-1', requestId: 'cli-attach', baseRevision: revision, billId: 'route-2', documentBase64: Buffer.from('%PDF-1.4 synthetic cli bill\n').toString('base64') })];
  const cliBusy = await runProjects(cliAttach, env);
  assert.equal(cliBusy.code, 1);
  assert.match(cliBusy.stderr, /^document_write_busy: /);
  assert.equal(rename.attempts(), 10);
  assert.equal(store.read('job-synthetic-1')!.revision, revision);

  held = false;
  const attached = await runProjects(cliAttach, env);
  assert.equal(attached.code, 0, attached.stderr);
  assert.deepEqual([JSON.parse(attached.stdout).result.revision, JSON.parse(attached.stdout).result.replayed], [revision + 1, false]);
  assert.equal(JSON.parse((await runProjects(cliAttach, env)).stdout).result.replayed, true);
  // The app's held attach was based on the earlier revision, so its exact repeat meets the existing stale rule.
  assert.equal((await post(appAttach)).status, 409);
  assert.equal(rename.attempts(), 11);
  const closed = once(server, 'close');
  server.close();
  await closed;
});
