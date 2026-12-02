import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import type { OperationAnswer } from '../server/operations.ts';
import type { DrawCommand } from '../src/draws/commands.ts';
import { createDrawsDraftStorage } from '../src/draws/draft-storage.ts';
import { drawsDraftTransport, syncDrawsOnce } from '../src/draws/draft-sync.ts';
import { drawHelperRow, drawTotals, entryCents, findDraw } from '../src/draws/engine.ts';
import { drawsScreenHooks, readDrawsStanding } from '../src/draws/http-transport.ts';
import type { Actor, DrawBook } from '../src/draws/model.ts';
import {
  canRunOnline, drawsDifferences, dropEdit, enqueue, keepDeviceEdits, nextSend, shownBook, useSavedCopy,
  type DrawsSend, type LocalDraws,
} from '../src/draws/offline-draft.ts';
import { drawsDeviceStatus } from '../src/shell/status.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const jobId = 'synthetic-draws-offline';
const doors = 'exterior-doors';
const first = '1';
const second = '2';
const third = '3';
const amount = (drawId: string, currentCents: number): DrawCommand => ({ type: 'set_line_amount', drawId, lineId: doors, currentCents });
const charge = (drawId: string, amountCents: number): DrawCommand => ({
  type: 'add_contingency_row', drawId,
  row: { taxable: true, rowId: `charge-${drawId}`, description: 'Synthetic charge', amountCents, attributedLineId: doors, costCode: null },
});
const billed = (book: DrawBook, drawId: string) => entryCents(findDraw(book, drawId), doors);
const runFile = promisify(execFile);

test('Draws offline run persists, replays as a person and resolves competing CLI edits within the line and pool limits', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-draws-offline-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => {
      response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: error.message }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  let connected = true;
  const appFetch = (async (path, init) => {
    if (!connected) throw new Error('Synthetic device lost its connection');
    return fetch(`${api}${String(path)}`, init);
  }) as typeof fetch;
  const transport = drawsDraftTransport(appFetch);
  const hooks = drawsScreenHooks(jobId, appFetch);
  const items = new Map<string, string>();
  const backing = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value); },
    removeItem: (key: string) => { items.delete(key); },
  };
  let storage = createDrawsDraftStorage(backing);
  let requestSequence = 0;
  const requestId = () => `offline-run-${++requestSequence}`;

  async function cli<T = { revision: number }>(name: string, input: Record<string, unknown> = {}): Promise<T> {
    const { stdout } = await runFile(process.execPath, [
      '--experimental-strip-types', 'agent/projects.ts', name, '--input', JSON.stringify({ jobId, ...input }),
    ], { cwd: root, env: { ...process.env, PROJECTS_API: api, PROJECTS_ACTOR_LABEL: 'Synthetic competing CLI' }, timeout: 30_000 });
    const answer = JSON.parse(stdout) as OperationAnswer;
    if (!answer.ok) assert.fail(`${name}: ${answer.error.code} ${answer.error.message}`);
    return answer.result as T;
  }
  const write = async (name: string, input: Record<string, unknown>) => {
    const { revision } = await cli('draws.get_book');
    return cli(`draws.${name}`, { baseRevision: revision, requestId: requestId(), ...input });
  };
  const saved = () => transport.read(jobId);
  const readDraft = (drawId: string) => cli<{ data: { totals: ReturnType<typeof drawTotals> } }>('draws.get_draw', { drawId });
  const addCharge = (drawId: string, amountCents: number) => enqueueEdit(charge(drawId, amountCents));

  await cli('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Synthetic Job Site' });
  const started = await cli('estimate.start', { baseRevision: 1, requestId: requestId() });
  const priced = await cli('estimate.set_quantity', { baseRevision: started.revision, requestId: requestId(), lineId: doors, quantity: 3 });
  const taxed = await cli('estimate.set_tax_rate', { baseRevision: priced.revision, requestId: requestId(), taxRateBps: 825 });
  const accepted = await cli('estimate.accept', { requestId: requestId(), estimateRevision: taxed.revision, contingencyCents: 50_000 });
  await cli('contract.record_signed', { baseRevision: accepted.revision, requestId: requestId(), signedBy: 'Synthetic Customer', signedOn: '2020-01-01' });
  const standing = await readDrawsStanding(jobId, appFetch, storage);
  assert.equal(standing.kind, 'accepted');
  assert.equal(standing.source, 'server');
  assert.deepEqual(standing.state.book.lines.map(({ approvedCents }) => approvedCents), [22_000, 0, 148_500]);
  assert.equal(standing.state.book.contingency.fundedCents, 50_000);

  const load = () => {
    const loaded = storage.load(jobId);
    assert.equal(loaded.status, 'loaded');
    return loaded.record;
  };
  let local = load();
  const access = {
    get: () => local,
    set: (next: LocalDraws) => { local = next; assert.ok(storage.save(next)); },
  };
  const step = () => syncDrawsOnce(access, transport, { retryScheduled: true });
  function enqueueEdit(command: DrawCommand) {
    const result = enqueue(local, command, requestId);
    if (!result.ok) assert.fail(`${result.code}: ${result.message}`);
    access.set(result.record);
  }
  function refusedLocally(command: DrawCommand, code: string) {
    const result = enqueue(local, command, requestId);
    assert.ok(!result.ok);
    assert.equal(result.code, code);
    assert.equal(result.record, local);
  }

  // Start draft 1, cut the device's transport, and reopen against the same browser storage.
  enqueueEdit({ type: 'create_draft', drawId: first });
  assert.equal(await step(), 'sent');
  const revision = local.base.revision;
  connected = false;
  enqueueEdit({ type: 'apply_percent_complete', drawId: first, lineId: 'materials', percentCompleteBps: 5000 });
  enqueueEdit(amount(first, 74_250));
  enqueueEdit({ type: 'set_line_note', drawId: first, lineId: doors, note: 'Synthetic first note' });
  addCharge(first, 12_000);
  const totals = drawTotals(shownBook(local), first);
  assert.equal(entryCents(findDraw(shownBook(local), first), 'materials'), 11_000);
  assert.deepEqual([totals.subtotalCents, totals.taxCents, totals.customerChargeCents], [97_250, 8_023, 105_273]);
  assert.equal((await readDraft(first)).data.totals.subtotalCents, 0);
  storage = createDrawsDraftStorage(backing);
  const reopened = await readDrawsStanding(jobId, appFetch, storage);
  assert.equal(reopened.kind, 'accepted');
  assert.equal(reopened.source, 'device');
  assert.equal(reopened.state.revision, revision);
  assert.deepEqual(load(), local);
  local = load();
  assert.equal(local.queue.length, 4);
  assert.equal(drawsDeviceStatus(local, () => {}, false).short, 'Not sent');
  assert.equal(canRunOnline(local), false);

  assert.equal(await step(), 'unknown');
  connected = true;
  const requests: DrawsSend[] = [];
  for (let offset = 0; offset < 4; offset++) {
    const request = nextSend(local);
    assert.ok(request);
    assert.equal(request.baseRevision, revision + offset);
    requests.push(request);
    assert.equal(await step(), 'sent');
  }
  const history = await cli<{ data: { operation: string; actor: Actor }[] }>('draws.history');
  assert.deepEqual(history.data.slice(-4).map(({ operation, actor }) => [operation, actor.kind]), [
    ['draws.apply_percent_complete', 'person'], ['draws.set_line_amount', 'person'],
    ['draws.set_line_note', 'person'], ['draws.add_contingency_row', 'person'],
  ]);
  for (const request of requests) {
    const replay = await transport.send(request);
    assert.ok(replay.ok && replay.replayed);
  }
  assert.equal((await saved()).revision, revision + 4);
  assert.deepEqual((await readDraft(first)).data.totals, totals);

  connected = false;
  enqueueEdit(amount(first, 80_000));
  await write('register_bill', {
    source: 'synthetic_feed',
    bill: { billId: 'synthetic-bill', vendorLabel: 'Synthetic Supply', billNumber: 'B-1', description: 'Materials', amountCents: 10_000 },
  });
  const competing = await write('set_line_amount', { drawId: first, lineId: doors, currentCents: 100_000 });
  connected = true;
  assert.equal(await step(), 'checked');
  assert.equal(await step(), 'idle');
  assert.equal((await saved()).revision, competing.revision, 'nothing was written during conflict detection');
  assert.equal(billed(shownBook(local), first), 80_000);
  assert.ok(local.conflict);
  assert.deepEqual(drawsDifferences(shownBook(local), local.conflict.serverBook), [
    'Draft 1 · Exterior doors: This Draw $800.00 on this device, $1,000.00 saved',
    'Vendor bill Synthetic Supply B-1: only in the saved copy',
  ]);
  const replacedRequestId = local.queue[0]?.requestId;
  access.set(keepDeviceEdits(local, requestId));
  assert.notEqual(local.queue[0]?.requestId, replacedRequestId);
  assert.equal(await step(), 'sent');
  assert.equal(billed((await saved()).book, first), 80_000);
  assert.equal((await saved()).book.bills[0]?.billId, 'synthetic-bill');

  enqueueEdit({ type: 'create_draft', drawId: second });
  assert.equal(await step(), 'sent');
  connected = false;
  enqueueEdit(amount(second, 80_000));
  await write('issue_draw', { drawId: first });
  connected = true;
  assert.equal(await step(), 'checked');
  access.set(keepDeviceEdits(local, requestId));
  assert.equal(await step(), 'sent');
  assert.equal(local.refusal?.code, 'line_ceiling_exceeded');
  assert.equal(billed((await saved()).book, second), 0);
  assert.equal(billed((await saved()).book, first), 80_000);
  assert.ok(local.refusal);
  access.set(dropEdit(local, local.refusal.requestId));
  refusedLocally(amount(second, 68_501), 'line_ceiling_exceeded');
  enqueueEdit(amount(second, 68_500));
  assert.equal(await step(), 'sent');
  assert.equal(billed((await saved()).book, second), 68_500);

  enqueueEdit({ type: 'create_draft', drawId: third });
  assert.equal(await step(), 'sent');
  connected = false;
  addCharge(second, 30_000);
  const otherCharge = charge(third, 30_000);
  assert.equal(otherCharge.type, 'add_contingency_row');
  await write('add_contingency_row', { drawId: third, row: otherCharge.row });
  connected = true;
  assert.equal(await step(), 'checked');
  access.set(keepDeviceEdits(local, requestId));
  assert.equal(await step(), 'sent');
  assert.equal(local.refusal?.code, 'contingency_overdraw');
  assert.ok(local.refusal);
  enqueueEdit({ type: 'set_line_note', drawId: second, lineId: doors, note: 'After refused charge' });
  assert.equal(await step(), 'idle');
  assert.match(drawsDeviceStatus(local, () => {}, false).detail, /2 edits are waiting/);
  assert.equal(findDraw(shownBook(local), second).entries.find((entry) => entry.lineId === doors)?.note, undefined, 'the refused head hides the later edit until resolved');
  access.set(dropEdit(local, local.refusal.requestId));
  assert.equal(findDraw(shownBook(local), second).entries.find((entry) => entry.lineId === doors)?.note, 'After refused charge');
  assert.equal(await step(), 'sent');
  refusedLocally(charge(second, 8_001), 'contingency_overdraw');
  addCharge(second, 8_000);
  assert.equal(await step(), 'sent');
  const finalState = await hooks.onReload();
  assert.ok(finalState);
  assert.equal(findDraw(finalState.book, second).contingencyRows[0]?.amountCents, 8_000);
  assert.equal(findDraw(finalState.book, third).contingencyRows[0]?.amountCents, 30_000);
  assert.equal(findDraw(finalState.book, first).contingencyRows[0]?.amountCents, 12_000);

  enqueueEdit(amount(second, 68_000));
  await write('set_line_amount', { drawId: second, lineId: doors, currentCents: 67_000 });
  assert.equal(await step(), 'checked');
  access.set(useSavedCopy(local));
  assert.equal(local.queue.length, 0);
  assert.equal(billed(shownBook(local), second), 67_000);
  assert.deepEqual(shownBook(local), (await saved()).book);

  const priorRevision = local.base.revision;
  connected = false;
  const note = { type: 'set_line_note', drawId: second, lineId: doors, note: 'Device note' } as const;
  enqueueEdit(note);
  enqueueEdit({ type: 'bill_remainder', drawId: second, lineId: doors });
  const visible = drawHelperRow(shownBook(local), second, doors);
  assert.deepEqual([visible.note, visible.actualDrawCents, visible.percentCompleteBps], ['Device note', 68_500, 10000]);
  assert.equal(await step(), 'unknown');
  connected = true;
  const noteSend = nextSend(local)!;
  assert.equal(await step(), 'sent');
  const remainderSend = nextSend(local)!;
  assert.equal(await step(), 'sent');
  for (const request of [noteSend, remainderSend]) {
    const replay = await transport.send(request);
    assert.ok(replay.ok && replay.replayed);
  }
  assert.equal((await saved()).revision, priorRevision + 2);
  assert.deepEqual(drawHelperRow((await saved()).book, second, doors), visible);

  connected = false;
  enqueueEdit({ ...note, note: 'New device note' });
  await write('set_line_note', { drawId: second, lineId: doors, note: 'Competing note' });
  connected = true;
  assert.equal(await step(), 'checked');
  assert.equal(await step(), 'idle');
  assert.deepEqual(drawsDifferences(shownBook(local), local.conflict!.serverBook), [
    'Draft 2 · Exterior doors: Note "New device note" on this device, "Competing note" saved',
  ]);
});
