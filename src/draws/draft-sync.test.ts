import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation } from '../../server/operations.ts';
import { operationRequestFor, type CommandResult } from './client.ts';
import type { DrawCommand } from './commands.ts';
import { customerDrawSources, type RecordCustomerDraw } from './customer-draws.ts';
import { drawsDraftTransport, syncDrawsOnce } from './draft-sync.ts';
import { drawsSaveText } from './offline-draft.ts';
import { contingencyLedger, drawTotals, entryCents, findDraw } from './engine.ts';
import type { Actor, DrawBook } from './model.ts';
import {
  canRunOnline, drawsDifferences, dropEdit, enqueue, keepDeviceEdits, localFromServer, nextSend,
  recoverAfterReload, recoverStaleSending, shownBook, useSavedCopy, type DrawsSend, type LocalDraws,
} from './offline-draft.ts';

const jobId = 'synthetic-job';
const options = { retryScheduled: true, now: () => 100 };
const doors = 'exterior-doors';
const agent = { kind: 'agent', label: 'Synthetic writer' } as const;
const create = (drawId: string): DrawCommand => ({ type: 'create_draft', drawId });
const amount = (drawId: string, currentCents: number): DrawCommand => ({ type: 'set_line_amount', drawId, lineId: doors, currentCents });
const note = (drawId: string, value: number): DrawCommand => ({ type: 'set_line_note', drawId, lineId: doors, note: String(value) });
const charge = (drawId: string, amountCents: number): DrawCommand => ({
  type: 'add_contingency_row', drawId, row: { taxable: true, rowId: `charge-${drawId}`, description: 'Synthetic charge', amountCents, attributedLineId: doors, costCode: null },
});
const cents = (book: DrawBook, drawId: string) => entryCents(findDraw(book, drawId), doors);

async function setup(t: TestContext, ...draftIds: string[]) {
  const directory = mkdtempSync(join(tmpdir(), 'draws-device-queue-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  let sequence = 0;
  const newId = () => `request-${++sequence}`;
  function getResult<T>(name: string, input: Record<string, unknown> = {}): T {
    const answer = runOperation(store, name, { jobId, ...input }, agent);
    if (!answer.ok) assert.fail(`${name}: ${answer.error.code}: ${answer.error.message}`);
    return answer.result as T;
  }
  getResult('job.create', { customerName: 'Sample Customer', siteLabel: '100 Synthetic Street' });
  const started = getResult<{ revision: number }>('estimate.start', { baseRevision: 1, requestId: newId() });
  const priced = getResult<{ revision: number }>('estimate.set_quantity', { baseRevision: started.revision, requestId: newId(), lineId: doors, quantity: 3 });
  getResult('estimate.set_tax_rate', { baseRevision: priced.revision, requestId: newId(), taxRateBps: 0 });
  const accepted = getResult<{ revision: number }>('estimate.accept', { requestId: newId(), contingencyCents: 50_000 });
  getResult('contract.record_signed', { baseRevision: accepted.revision, requestId: newId(), signedBy: 'Synthetic Customer', signedOn: '2020-01-01' });

  function editServer(command: DrawCommand) {
    const { revision } = getResult<{ revision: number }>('draws.get_book');
    const { name, input } = operationRequestFor(jobId, { command, requestId: newId(), baseRevision: revision });
    return getResult<{ revision: number }>(name, input);
  }
  for (const id of draftIds) editServer(create(id));

  const sent: { name: string; input: Record<string, unknown>; actor: Actor }[] = [];
  const fault: { write?: 'offline' | 'lose' | 'damaged'; read?: 'offline' } = {};
  const transport = drawsDraftTransport(async (url, init) => {
    const name = String(url).split('/').at(-1)!;
    const { input, actor } = JSON.parse(String(init?.body)) as { input: Record<string, unknown>; actor: Actor };
    if (name === 'draws.get_book') {
      if (fault.read) throw new Error('the read connection dropped');
    } else {
      sent.push({ name, input, actor });
      if (fault.write === 'offline') throw new Error('the write connection dropped');
      if (fault.write === 'damaged') return Response.json({ ok: false, operation: name, error: { code: 'store_damaged', message: 'Read failed.' } }, { status: 503 });
    }
    const answer = runOperation(store, name, input, actor);
    if (name !== 'draws.get_book' && fault.write === 'lose') throw new Error('the write reply was lost');
    return Response.json(answer);
  });
  let local = localFromServer(jobId, await transport.read(jobId));
  const access = { get: () => local, set: (record: LocalDraws) => { local = record; } };
  function add(command: DrawCommand) {
    const result = enqueue(local, command, newId);
    if (!result.ok) assert.fail(`${result.code}: ${result.message}`);
    access.set(result.record);
  }
  function checkLocalRefusal(command: DrawCommand, code: string) {
    const result = enqueue(local, command, newId);
    assert.ok(!result.ok);
    assert.equal(result.code, code);
    assert.equal(result.record, local);
  }
  return { access, add, checkLocalRefusal, transport, sent, fault, editServer, newId, getResult,
    step: () => syncDrawsOnce(access, transport, options), saved: () => transport.read(jobId) };
}

test('four offline edits survive serialization, sync in order and replay without another revision', async (t) => {
  const { access, add, transport, sent, fault, step, saved } = await setup(t, '1');
  const base = access.get().base.revision;
  add({ type: 'apply_percent_complete', drawId: '1', lineId: 'materials', percentCompleteBps: 5000 });
  add(amount('1', 74_250));
  add(note('1', 825));
  add(charge('1', 12_000));
  const totals = drawTotals(shownBook(access.get()), '1');
  assert.deepEqual([totals.subtotalCents, totals.taxCents, totals.customerChargeCents], [97_250, 0, 97_250]);
  assert.equal(drawTotals((await saved()).book, '1').subtotalCents, 0);
  access.set(recoverAfterReload(JSON.parse(JSON.stringify(access.get())) as LocalDraws));
  assert.equal(access.get().queue.length, 4);
  assert.equal(access.get().saveState, 'local');
  assert.equal(canRunOnline(access.get()), false);
  fault.write = 'offline';
  assert.equal(await step(), 'unknown');
  fault.write = undefined;

  const requests: DrawsSend[] = [];
  for (let i = 0; i < 4; i++) {
    const request = nextSend(access.get());
    assert.ok(request);
    assert.equal(request.baseRevision, base + i);
    requests.push(request);
    assert.equal(await step(), 'sent');
    assert.equal(access.get().base.revision, base + i + 1);
  }
  assert.deepEqual(sent[0], sent[1]);
  assert.deepEqual(sent.slice(1).map(({ name }) => name), [
    'draws.apply_percent_complete', 'draws.set_line_amount', 'draws.set_line_note', 'draws.add_contingency_row',
  ]);
  assert.ok(sent.every(({ actor }) => actor.kind === 'person'));
  assert.equal(await step(), 'idle');
  assert.equal(canRunOnline(access.get()), true);
  for (const request of requests) {
    const answer = await transport.send(request);
    assert.ok(answer.ok && answer.replayed);
  }
  const final = await saved();
  assert.equal(final.revision, base + 4);
  assert.deepEqual(drawTotals(final.book, '1'), totals);
});

test('an old queued Done request stays available as a refusal and keeps later edits', async (t) => {
  const { access, add, sent, step, saved } = await setup(t, '1');
  add(note('1', 825));
  const device = access.get();
  const old = { requestId: 'before-release-rule', command: { type: 'mark_line_done', lineId: doors, done: true }, sentBaseRevision: null } as const;
  access.set({ ...device, queue: [old, ...device.queue] });
  const before = await saved();
  assert.equal(shownBook(access.get()).lines.find((line) => line.lineId === doors)?.done, false);

  assert.equal(await step(), 'sent');
  const refused = access.get();
  assert.equal(refused.saveState, 'refused');
  assert.equal(refused.refusal?.requestId, old.requestId);
  assert.equal(refused.refusal?.code, 'line_finish_quote_required');
  assert.deepEqual(refused.queue.map(({ requestId }) => requestId), [old.requestId, device.queue[0]!.requestId]);
  assert.equal(sent[0]?.input.requestId, old.requestId);
  assert.deepEqual(await saved(), before);

  access.set(dropEdit(refused, old.requestId));
  assert.equal(await step(), 'sent');
  const after = await saved();
  assert.equal(after.book.draws[0]?.entries.find((entry) => entry.lineId === doors)?.note, '825');
  assert.equal(after.book.lineFinishMovements, undefined);
});

test('a lost answer is resolved by exact replay before pausing for the competing revision', async (t) => {
  const { access, add, sent, fault, step, saved, editServer, newId } = await setup(t, '1');
  add(note('1', 825));
  add(amount('1', 80_000));
  fault.write = 'damaged';
  assert.equal(await step(), 'unknown');
  fault.write = 'lose';
  assert.equal(await step(), 'unknown');
  const noteRevision = (await saved()).revision;
  editServer({ type: 'register_bill', source: 'synthetic_feed', bill: {
    billId: 'bill-1', vendorLabel: 'Sample Supply', billNumber: 'S-1', description: 'Synthetic material', amountCents: 10_000,
  } });
  const competitor = editServer(amount('1', 100_000)).revision;
  fault.write = undefined;
  fault.read = 'offline';
  assert.equal(await step(), 'unreachable');
  assert.equal(access.get().base.revision, noteRevision);
  assert.equal(access.get().queue.length, 1);
  assert.equal(access.get().saveState, 'conflict');
  assert.deepEqual(sent[0], sent[1]);
  assert.deepEqual(sent[1], sent[2]);
  assert.equal(nextSend(access.get()), null);
  assert.equal(keepDeviceEdits(access.get()), access.get());
  fault.read = undefined;
  assert.equal(await step(), 'checked');
  const local = access.get();
  assert.equal(local.conflict?.serverRevision, competitor);
  assert.equal((await saved()).revision, competitor, 'replaying the note adds no revision');
  assert.equal(cents(shownBook(local), '1'), 80_000);
  assert.deepEqual(drawsDifferences(shownBook(local), local.conflict!.serverBook), [
    'Draft 1 · Exterior doors: This Draw $800.00 on this device, $1,000.00 saved',
    'Vendor bill Sample Supply S-1: only in the saved copy',
  ]);
  assert.equal(await step(), 'idle');
  assert.equal(canRunOnline(useSavedCopy(local)), true);
  assert.equal(cents(shownBook(useSavedCopy(local)), '1'), 100_000);
  access.set(keepDeviceEdits(local, newId));
  assert.notEqual(access.get().queue[0].requestId, local.queue[0].requestId);
  assert.equal(nextSend(access.get())?.baseRevision, competitor);
  assert.equal(await step(), 'sent');
  const final = await saved();
  assert.equal(cents(final.book, '1'), 80_000);
  assert.equal(final.book.bills[0].billId, 'bill-1');
});

test('stale create keeps the queue, then dropping the refused create cannot edit the other draft with its ID', async (t) => {
  const { access, add, sent, step, saved, editServer, newId } = await setup(t);
  add(create('same'));
  add(amount('same', 77_000));
  add(note('same', 825));
  add(create('different'));
  add(note('different', 0));
  editServer(create('same'));
  const competingRevision = editServer(amount('same', 10_000)).revision;
  assert.equal(await step(), 'checked');
  assert.equal(access.get().saveState, 'conflict');
  assert.equal(access.get().queue.length, 5);
  assert.equal(cents(shownBook(access.get()), 'same'), 77_000);
  assert.equal((await saved()).revision, competingRevision);
  assert.equal(await step(), 'idle');
  assert.equal(sent.length, 1);
  const staleIds = access.get().queue.map(({ requestId }) => requestId);
  access.set(keepDeviceEdits(access.get(), newId));
  assert.ok(access.get().queue.every((item) => !staleIds.includes(item.requestId)));
  assert.equal(nextSend(access.get())?.baseRevision, competingRevision);
  assert.equal(cents(shownBook(access.get()), 'same'), 10_000);
  assert.equal(await step(), 'sent');
  assert.equal(access.get().refusal?.code, 'draw_exists');
  assert.equal(await step(), 'idle');
  assert.equal(canRunOnline(access.get()), false);
  access.set(dropEdit(access.get(), access.get().refusal!.requestId));
  assert.deepEqual(access.get().queue.map(({ command }) => command), [create('different'), note('different', 0)]);
  assert.equal(await step(), 'sent');
  assert.equal(await step(), 'sent');
  const final = await saved();
  assert.equal(cents(final.book, 'same'), 10_000);
  assert.equal(findDraw(final.book, 'same').entries.find((entry) => entry.lineId === doors)?.note, undefined);
  assert.equal(findDraw(final.book, 'different').entries.find((entry) => entry.lineId === doors)?.note, '0');
});

test('line and pool limits hold offline and at sync to the cent, including another draft reservation', async (t) => {
  const { access, add, checkLocalRefusal, step, saved, editServer, newId } = await setup(t, '1', '2', '3');
  // Start with an unissued first draw, so both of these edits are valid on the device.
  editServer(amount('1', 80_000));
  editServer(note('1', 0));
  editServer(charge('1', 12_000));
  access.set(localFromServer(jobId, await saved()));
  checkLocalRefusal(amount('2', 148_501), 'line_ceiling_exceeded');
  checkLocalRefusal(charge('2', 38_001), 'contingency_overdraw');
  add(amount('2', 68_501));
  add(charge('2', 8_001));
  editServer({ type: 'issue_draw', drawId: '1' });
  const revision = editServer(charge('3', 30_000)).revision;
  assert.equal(await step(), 'checked');
  assert.equal(access.get().saveState, 'conflict');
  access.set(keepDeviceEdits(access.get(), newId));
  assert.equal(await step(), 'sent');
  assert.equal(access.get().refusal?.code, 'line_ceiling_exceeded');
  assert.equal((await saved()).revision, revision);
  access.set(dropEdit(access.get(), access.get().refusal!.requestId));
  assert.equal(await step(), 'sent');
  assert.equal(access.get().refusal?.code, 'contingency_overdraw');
  assert.equal((await saved()).revision, revision);
  access.set(dropEdit(access.get(), access.get().refusal!.requestId));

  add(amount('2', 68_500));
  add(charge('2', 8_000));
  assert.equal(await step(), 'sent');
  assert.equal(await step(), 'sent');
  const final = await saved();
  assert.equal(cents(final.book, '1') + cents(final.book, '2'), 148_500);
  assert.equal(contingencyLedger(final.book).remainingCents, 0);
  assert.equal(findDraw(final.book, '3').contingencyRows[0].amountCents, 30_000);
});

function purchaseOn(base: { book: DrawBook; revision: number }, sourceLineId: string | null, amountCents: number): RecordCustomerDraw {
  return {
    type: 'record_customer_draw', customerDrawId: sourceLineId ? 'line-purchase' : 'pool-purchase', sourceLineId,
    amountCents, description: 'Synthetic customer purchase', date: '2026-11-18', confirmedRevision: base.revision,
    confirmedAvailableCents: customerDrawSources(base.book).find((source) => source.sourceLineId === sourceLineId)!.availableCents,
  };
}

test('older queued contractor edits cannot spend customer reserves on the line or pool', async (t) => {
  const { access, add, step, saved, editServer, newId } = await setup(t, '1', '2');
  editServer(amount('1', 20_000));
  editServer(amount('2', 10_000));
  editServer(charge('1', 12_000));
  access.set(localFromServer(jobId, await saved()));
  add(amount('1', 98_501));
  add(charge('2', 8_001));
  add(note('2', 42));
  editServer(purchaseOn(await saved(), doors, 40_000));
  const revision = editServer(purchaseOn(await saved(), null, 30_000)).revision;
  assert.equal(await step(), 'checked');
  assert.equal(access.get().saveState, 'conflict');
  access.set(keepDeviceEdits(access.get(), newId));
  assert.equal(cents(shownBook(access.get()), '1'), 20_000);
  for (const code of ['line_customer_draw_limit', 'contingency_overdraw']) {
    assert.equal(await step(), 'sent');
    assert.equal(access.get().refusal?.code, code);
    assert.equal((await saved()).revision, revision);
    access.set(dropEdit(access.get(), access.get().refusal!.requestId));
  }
  assert.equal(await step(), 'sent');
  add(amount('1', 98_500));
  add(charge('2', 8_000));
  assert.equal(await step(), 'sent');
  assert.equal(await step(), 'sent');
  const final = await saved();
  assert.equal(cents(final.book, '1'), 98_500);
  assert.equal(cents(final.book, '2'), 10_000);
  assert.equal(findDraw(final.book, '2').entries.find((entry) => entry.lineId === doors)?.note, '42');
  assert.equal(contingencyLedger(final.book).remainingCents, 0);
});

test('confirmed customer draws retry the exact request after a lost reply and preserve intent after a stale refusal', async (t) => {
  const { access, add, step, saved, editServer, newId, sent, fault, checkLocalRefusal } = await setup(t, '1');
  const command = purchaseOn(await saved(), doors, 30_025);
  add(command);
  assert.equal(shownBook(access.get()).customerDraws, undefined);
  checkLocalRefusal(purchaseOn(await saved(), null, 500), 'draws_edits_unsent');
  fault.write = 'lose';
  assert.equal(await step(), 'unknown');
  assert.equal((await saved()).book.customerDraws?.length, 1);
  assert.equal(shownBook(access.get()).customerDraws, undefined);
  add(note('1', 24));
  access.set(recoverAfterReload(access.get()));
  delete fault.write;
  assert.equal(await step(), 'sent');
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(await step(), 'sent');
  assert.equal((await saved()).revision, command.confirmedRevision + 2);

  const stale = purchaseOn(await saved(), null, 450);
  add(stale);
  const queued = access.get().queue[0];
  add(note('1', 25));
  const revision = editServer(charge('1', 100)).revision;
  assert.equal(await step(), 'checked');
  const count = sent.length;
  access.set(keepDeviceEdits(access.get(), newId));
  assert.equal(access.get().refusal?.code, 'customer_draw_confirmation_stale');
  assert.deepEqual(access.get().queue[0]?.command, stale);
  assert.equal(access.get().queue[0]?.requestId, queued.requestId);
  assert.equal(await step(), 'idle');
  assert.equal(sent.length, count);
  assert.equal((await saved()).revision, revision);
  access.set(dropEdit(access.get(), queued.requestId));
  assert.equal(await step(), 'sent');
  const refreshed = purchaseOn(await saved(), null, 450);
  add(refreshed);
  assert.equal(await step(), 'sent');
  const final = await saved();
  assert.equal(final.book.customerDraws?.length, 2);
  assert.equal(findDraw(final.book, '1').entries.find((entry) => entry.lineId === doors)?.note, '25');
});

test('replayed percent uses the newly issued amount and queued edits to issued or deleted drafts are refused', async (t) => {
  const { access, add, step, saved, editServer, newId } = await setup(t, '1', '2', '3');
  editServer(amount('1', 80_000));
  editServer(note('1', 0));
  access.set(localFromServer(jobId, await saved()));
  add({ type: 'apply_percent_complete', drawId: '2', lineId: doors, percentCompleteBps: 10000 });
  add(amount('1', 100));
  add(note('3', 0));
  assert.equal(cents(shownBook(access.get()), '2'), 148_500);
  editServer({ type: 'issue_draw', drawId: '1' });
  editServer({ type: 'remove_draft', drawId: '3' });
  const originalPacket = findDraw((await saved()).book, '1').issue?.snapshot;
  await step();
  access.set(keepDeviceEdits(access.get(), newId));
  assert.equal(cents(shownBook(access.get()), '2'), 68_500);
  await step();
  assert.equal(cents((await saved()).book, '2'), 68_500);
  await step();
  assert.equal(access.get().refusal?.code, 'draw_issued_locked');
  access.set(dropEdit(access.get(), access.get().refusal!.requestId));
  await step();
  assert.equal(access.get().refusal?.code, 'unknown_draw');
  const final = await saved();
  assert.deepEqual(findDraw(final.book, '1').issue?.snapshot, originalPacket);
  assert.ok(!final.book.draws.some((draw) => draw.drawId === '3'));
});

test('a second tab waits for the sending lease, then only retries the same request', async (t) => {
  const { access, add, transport, sent, saved } = await setup(t, '1');
  add(amount('1', 300));
  const revision = access.get().base.revision;
  let finishFirst: (reply: CommandResult) => void = () => assert.fail('the first request did not start');
  const first = new Promise<CommandResult>((resolve) => { finishFirst = resolve; });
  const request = nextSend(access.get());
  assert.ok(request);
  const pending = syncDrawsOnce(access, { ...transport, send: (firstRequest) => { assert.deepEqual(firstRequest, request); return first; } }, options);
  assert.equal(access.get().saveState, 'sending');
  const reloaded = JSON.parse(JSON.stringify(access.get())) as LocalDraws;
  access.set(recoverStaleSending(reloaded, 129, 30));
  assert.equal(await syncDrawsOnce(access, transport, options), 'idle');
  assert.equal(sent.length, 0);

  access.set(recoverStaleSending(reloaded, 130, 30));
  assert.deepEqual(nextSend(access.get()), request);
  const firstReply = await transport.send(request);
  assert.equal(await syncDrawsOnce(access, transport, { ...options, now: () => 130 }), 'sent');
  finishFirst(firstReply);
  assert.equal(await pending, 'idle');
  assert.deepEqual(sent[0], sent[1]);
  assert.equal((await saved()).revision, revision + 1);
});

test('a held Draws file (423 draws_save_busy) keeps the edit and retries the same request ID once released', async (t) => {
  const { access, add, sent, step, saved } = await setup(t, '1');
  const realRename = fs.renameSync;
  let held = true;
  let attempts = 0;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (held && String(to).endsWith('draws.json')) {
      attempts += 1;
      throw Object.assign(new Error('synthetic EBUSY'), { code: 'EBUSY' });
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  const before = await saved();
  add(amount('1', 80_000));
  const queued = access.get().queue[0].requestId;

  assert.equal(await step(), 'unknown');
  assert.equal(access.get().saveState, 'uncertain');
  assert.equal(access.get().queue.length, 1, 'the edit stays on this device');
  assert.equal(access.get().refusal ?? null, null, 'not shown as refused');
  assert.equal(drawsSaveText(access.get()), 'The last save was not confirmed. Your edits are on this device. It will check the server again shortly, or use Check now.');
  assert.equal(cents(shownBook(access.get()), '1'), 80_000);
  assert.equal(await step(), 'unknown', 'still held: the same request again');
  assert.equal(attempts, 10);
  assert.equal((await saved()).revision, before.revision, 'nothing committed');

  held = false;
  assert.equal(await step(), 'sent');
  assert.deepEqual(sent.map(({ input }) => input.requestId), [queued, queued, queued]);
  assert.deepEqual(sent[0], sent[2], 'the retry is the exact request');
  const after = await saved();
  assert.equal(after.revision, before.revision + 1, 'saved once');
  assert.equal(cents(after.book, '1'), 80_000);
  assert.equal(access.get().saveState, 'synced');
});
