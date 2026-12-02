import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createDrawBook, drawsStoreFor } from '../../server/draws-operations.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation } from '../../server/operations.ts';
import { operationRequestFor, resultFromOperationAnswer, runScreenCommand, type CommandRequest, type ScreenState } from './client.ts';
import { readChosenFile } from './draws-documents.ts';
import { syntheticDrawBook } from './fixtures.ts';
import { maxBillDocumentBytes, messageForCode, type Actor } from './model.ts';
import { canRunOnline, enqueue, localFromServer, worksOffline } from './offline-draft.ts';
import { preflightBill, unresolvedBills } from './vendor-bills.ts';
import {
  billUnanswered, heldBillAfterReadback, holdVendorBill, vendorBillActions, vendorBillCommand, vendorBillState, vendorBillTransition as step,
  type HeldVendorBill, type VendorBillEvent,
} from './vendor-bill-dialog.ts';

const book = syntheticDrawBook();
const fields = { vendorLabel: 'Synthetic Vendor', billNumber: 'SYN-001', amount: '123.45', description: 'Synthetic materials', costCode: 'SYN-01' };
const entered = { ...vendorBillState(null), fields };
const create = { type: 'create', book } as const;
const actor: Actor = { kind: 'person' };
const now = () => '2026-12-01T20:00:00Z';
const today = () => '2026-12-01';

test('vendor bill dialog actions, allocation, and transition table', () => {
  const opening = vendorBillState(null);
  assert.equal(opening.billId, null);
  const typed = step(opening, { type: 'edit', field: 'vendorLabel', value: fields.vendorLabel });
  assert.equal(typed.send, undefined);
  assert.equal(typed.state.billId, null);
  assert.deepEqual(vendorBillActions(typed.state), ['Cancel', 'Create']);
  assert.equal(step(typed.state, { type: 'cancel' }).close, 'cancel');
  const creating = step(entered, create);
  assert.equal(creating.send, 12345);
  const pending = step(creating.state, { type: 'sending', billId: 'bill-dialog' }).state;
  assert.deepEqual(vendorBillActions(pending), []);
  const events: VendorBillEvent[] = [
    create, { type: 'cancel' }, { type: 'edit', field: 'amount', value: '1' },
    { type: 'reading-file' }, { type: 'file-read', result: null },
  ];
  for (const event of [...events, { type: 'close' } as const]) {
    assert.deepEqual(step(pending, event), { state: pending });
  }
  assert.equal(step(pending, { type: 'answered', message: null }).close, 'saved');
  const message = messageForCode('document_digest_mismatch');
  const refused = step(pending, { type: 'answered', message }).state;
  assert.equal(refused.fields, fields);
  assert.deepEqual(refused.fieldError, { field: 'file', message });
  const stopped = step(pending, { type: 'answered', message: messageForCode('server_unreachable') }).state;
  assert.equal(stopped.message, billUnanswered);
  assert.deepEqual(vendorBillActions(stopped), ['Close']);
  for (const event of [...events, { type: 'answered', message: null } as const, { type: 'sending', billId: 'ignored' } as const]) {
    assert.deepEqual(step(stopped, event), { state: stopped });
  }
  assert.equal(step(stopped, { type: 'close' }).close, 'closed');
  const busyMessage = messageForCode('store_busy');
  const busy = step(pending, { type: 'answered', message: busyMessage }).state;
  assert.equal(busy.message, busyMessage);
  assert.equal(busy.lostAnswer, false);
  assert.deepEqual(vendorBillActions(busy), ['Close']);
});

test('required fields and exact whole cents use the shared bill rules', () => {
  const cases = [
    ['vendorLabel', ' ', 'bill_field_required'],
    ['billNumber', '', 'bill_field_required'],
    ['amount', '', 'money_required'],
    ['amount', '-0.01', 'money_not_whole_cents'],
    ['amount', '1.001', 'money_not_whole_cents'],
    ['amount', '9007199254.75', 'amount_out_of_range'],
    ['costCode', 'x'.repeat(81), 'bill_field_invalid'],
  ] as const;
  for (const [field, value, code] of cases) {
    const input = { ...entered, fields: { ...fields, [field]: value } };
    const result = step(input, create);
    assert.equal(result.send, undefined, field);
    assert.equal(result.state.billId, null);
    assert.deepEqual(result.state.fieldError, { field, message: messageForCode(code) });
    assert.equal(result.state.fields[field], value);
  }
  const zero = { ...entered, fields: { ...fields, amount: '0', description: '', costCode: '' } };
  assert.equal(step(zero, create).send, 0);
});

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'vendor-bill-dialog-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const jobs = createJobStore(directory);
  const store = drawsStoreFor(jobs);
  const { jobId } = book;
  createDrawBook({ store, actor, now }, 'draws.create_book', { jobId, requestId: 'bill-book', book });
  const run = (name: string, input: Record<string, unknown>) => runOperation(jobs, name, { jobId, ...input }, actor, now, today);
  const saved = () => {
    const record = store.read(jobId);
    assert.ok(record);
    return record;
  };
  const send = (request: CommandRequest) => {
    const { name, input } = operationRequestFor(jobId, request);
    return resultFromOperationAnswer(run(name, input));
  };
  return { directory, run, saved, send };
}

async function syntheticFile() {
  const file = await readChosenFile(new File(['Synthetic bill bytes'], 'synthetic.pdf', { type: 'application/pdf' }));
  assert.ok(file && typeof file !== 'string');
  return file;
}

test('optional files are checked and exact and vendor-number duplicates are refused by the catalog', async (t) => {
  const { run, saved, send } = fixture(t);
  const file = await syntheticFile();
  const tooLarge = await readChosenFile(new File([new Uint8Array(maxBillDocumentBytes + 1)], 'oversize.pdf', { type: 'application/pdf' }));
  const bad = step(entered, { type: 'file-read', result: tooLarge });
  assert.deepEqual(bad.state.fieldError, { field: 'file', message: messageForCode('document_too_large') });
  assert.equal(step(bad.state, create).send, undefined);
  const chosen = step(entered, { type: 'file-read', result: file }).state;
  assert.equal(step(chosen, create).send, 12345);

  const command = vendorBillCommand(chosen, 'bill-file', 12345);
  const submit = (requestId: string, change = command, bytes: Uint8Array | undefined = file.bytes) =>
    send({ command: change, requestId, baseRevision: saved().revision, documentBytes: bytes });

  const wrongBytes = submit('wrong-bytes', command, new Uint8Array([1]));
  assert.equal(wrongBytes.ok, false);
  assert.equal(wrongBytes.code, 'document_digest_mismatch');
  assert.equal(saved().book.bills.length, 0);
  assert.equal(submit('with-file').ok, true);
  const stored = run('draws.read_bill_document', { billId: 'bill-file' });
  assert.ok(stored.ok);
  const document = (stored.result as { data: { sha256: string; bytesBase64: string } }).data;
  assert.equal(document.sha256, file.document.sha256);
  assert.deepEqual(Buffer.from(document.bytesBase64, 'base64'), Buffer.from(file.bytes));
  assert.equal(preflightBill(saved().book, 'Other synthetic vendor', 'OTHER', file.document.sha256).duplicate?.billId, 'bill-file');
  assert.equal(preflightBill(saved().book, ' synthetic  vendor ', 'syn 001', null).duplicate?.billId, 'bill-file');

  const fingerprintDuplicate = { ...command, bill: { ...command.bill, billId: 'bill-fingerprint', billNumber: 'OTHER' } };
  const sameFile = submit('same-file', fingerprintDuplicate);
  assert.equal(sameFile.ok, false);
  assert.equal(sameFile.code, 'duplicate_bill');
  const without = vendorBillCommand({ ...entered, file: null }, 'bill-pair', 12345);
  const samePair = send({ command: without, requestId: 'same-pair', baseRevision: saved().revision });
  assert.equal(samePair.ok, false);
  assert.equal(samePair.code, 'duplicate_bill');
  assert.equal(saved().book.bills.length, 1);

  const cleanFields = { ...fields, billNumber: 'SYN-002' };
  const noFile = vendorBillCommand({ fields: cleanFields, file: null }, 'bill-no-file', 0);
  assert.equal(send({ command: noFile, requestId: 'no-file', baseRevision: saved().revision }).ok, true);
  const bills = unresolvedBills(saved().book).bills;
  assert.equal(bills.length, 2);
  assert.equal(bills.find((bill) => bill.billId === 'bill-no-file')?.document, null);
});

for (const landed of [true, false]) {
  test(`a lost answer with the first write ${landed ? 'saved' : 'unsaved'} preserves one bill and its identity`, async (t) => {
    const { saved, send } = fixture(t);
    const initial = saved();
    const file = await syntheticFile();
    const opened = { ...entered, file };
    const first = step(opened, create);
    const pending = step(first.state, { type: 'sending', billId: 'bill-held' }).state;
    const command = vendorBillCommand(pending, 'bill-held', 12345);
    const lost = await runScreenCommand(initial, command, {
      actor, requestId: 'bill-first', documentBytes: file.bytes,
      onCommand(request) {
        if (landed) assert.equal(send(request).ok, true);
        throw new Error('Synthetic missing response');
      },
    });
    const stopped = step(pending, { type: 'answered', message: lost.error }).state;
    assert.equal(stopped.message, billUnanswered);
    assert.equal(step(stopped, { type: 'close' }).close, 'closed');
    const held: HeldVendorBill = { billId: stopped.billId!, fields: stopped.fields, file: stopped.file };
    assert.equal(heldBillAfterReadback(held, initial.book), held);
    const reopened = vendorBillState(heldBillAfterReadback(held, initial.book));
    assert.equal(reopened.file, file);
    assert.equal(reopened.billId, 'bill-held');
    const next = step(reopened, create);
    assert.equal(next.send, 12345);

    async function tryOpened(state: ScreenState, requestId: string) {
      let sent = 0;
      const result = await runScreenCommand(state, vendorBillCommand(reopened, reopened.billId!, 12345), {
        actor, requestId, documentBytes: reopened.file?.bytes,
        onCommand(request) { sent++; return send(request); },
      });
      return { result, sent, dialog: step(next.state, { type: 'answered', message: result.error }) };
    }
    if (landed) {
      const stale = await tryOpened(initial, 'bill-reopen-stale');
      assert.equal(stale.sent, 1);
      assert.equal(stale.result.code, 'stale_base_revision');
      assert.equal(stale.dialog.state.message, stale.result.error);
      assert.deepEqual(vendorBillActions(stale.dialog.state), ['Close']);
      const refreshedWhileOpen = await tryOpened(saved(), 'bill-reopen-current');
      assert.equal(refreshedWhileOpen.sent, 0);
      assert.equal(refreshedWhileOpen.result.code, 'duplicate_bill');
      assert.equal(refreshedWhileOpen.dialog.state.message, refreshedWhileOpen.result.error);
      assert.deepEqual(vendorBillActions(refreshedWhileOpen.dialog.state), ['Close']);
    } else {
      assert.equal(heldBillAfterReadback(held, saved().book), held);
      const created = await tryOpened(initial, 'bill-reopen-unsaved');
      assert.equal(created.sent, 1);
      assert.equal(created.result.ok, true);
      assert.equal(created.dialog.close, 'saved');
    }
    assert.equal(saved().book.bills.filter((bill) => bill.billId === held.billId).length, 1);
    assert.deepEqual(vendorBillState(heldBillAfterReadback(held, saved().book)), vendorBillState(null));
  });
}

test('closing a busy vendor bill keeps the exact request and selected file for Create on reopen', async (t) => {
  const { directory, saved, send, run } = fixture(t);
  const initial = saved();
  const file = await syntheticFile();
  const rename = fs.renameSync;
  let busy = true;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (busy && to === join(directory, 'draws.json')) throw Object.assign(new Error('busy Draws'), { code: 'EPERM' });
    return rename(from, to);
  });
  t.mock.method(Atomics, 'wait', () => 'timed-out');
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const wire: Array<ReturnType<typeof operationRequestFor>> = [];
  const onCommand = (request: CommandRequest) => {
    wire.push(operationRequestFor(book.jobId, request));
    return send(request);
  };

  const requestId = 'register-bill-busy';
  const billId = 'bill-busy';
  const first = step({ ...entered, file }, create);
  const pending = step(first.state, { type: 'sending', billId, request: { requestId } }).state;
  const refused = await runScreenCommand(initial, vendorBillCommand(pending, billId, first.send!), { actor, requestId, documentBytes: file.bytes, onCommand });
  assert.equal(refused.code, 'store_busy');
  assert.equal(saved().revision, initial.revision);
  assert.equal(saved().book.bills.length, 0);
  const stopped = step(pending, { type: 'answered', code: refused.code, message: refused.error, baseRevision: refused.baseRevision }).state;
  assert.deepEqual(vendorBillActions(stopped), ['Close']);
  const closed = step(stopped, { type: 'close' });
  assert.equal(closed.close, 'closed');
  const held = holdVendorBill(closed.state);
  assert.deepEqual(held, { fields, file, billId, request: { requestId, baseRevision: initial.revision } });
  const reopened = vendorBillState(heldBillAfterReadback(held, initial.book));
  const edited = step(reopened, { type: 'edit', field: 'amount', value: '124.00' });
  assert.equal(edited.state.request, null);
  assert.equal(edited.state.file, file);

  busy = false;
  const retry = step(reopened, create);
  const result = await runScreenCommand(initial, vendorBillCommand(retry.state, retry.state.billId!, retry.send!), {
    actor, requestId: retry.state.request?.requestId, retryBaseRevision: retry.state.request?.baseRevision,
    documentBytes: retry.state.file?.bytes, onCommand,
  });
  assert.deepEqual(wire[1], wire[0]);
  assert.equal(result.ok, true);
  assert.equal(saved().revision, initial.revision + 1);
  assert.deepEqual(saved().book.bills.map((bill) => bill.billId), [billId]);
  assert.equal(run('draws.read_bill_document', { billId }).ok, true);
});

test('a vendor bill uses the workspace online guard and cannot enter the Draws device queue', () => {
  const clean = localFromServer(book.jobId, { book, revision: 1, invoices: {} });
  const queued = enqueue(clean, { type: 'create_draft', drawId: 'draw-online-guard' }, () => 'req-draft');
  assert.ok(queued.ok);
  const command = vendorBillCommand(entered, 'bill-online-guard', 12345);
  assert.equal(worksOffline(command), false);
  assert.equal(canRunOnline(queued.record), false);
  assert.equal(enqueue(queued.record, command, () => assert.fail('a bill must not receive a queue ID')).ok, false);
});
