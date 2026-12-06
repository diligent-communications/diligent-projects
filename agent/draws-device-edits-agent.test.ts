import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { type OperationAnswer, runOperation } from '../server/operations.ts';
import { commitDraftField, type FieldDraft, refusedDraft } from '../src/draws/client.ts';
import { createDrawsDraftStorage, peekDrawsDraft } from '../src/draws/draft-storage.ts';
import { drawsDraftTransport, syncDrawsOnce } from '../src/draws/draft-sync.ts';
import { drawHelperRow } from '../src/draws/engine.ts';
import { type DrawBook, parsePercent } from '../src/draws/model.ts';
import { enqueue, localFromServer, recoverStaleSending, shownBook, type LocalDraws, type OfflineDrawCommand } from '../src/draws/offline-draft.ts';
import { createDeviceBridgeClient, type DeviceAdapter } from '../src/offline/device-edits-bridge.ts';
import { pairTestProfile } from '../src/offline/device-pairing-fixture.ts';
import { createDrawsDeviceActions } from '../src/offline/draws-device-edits.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const actor = { kind: 'agent', label: 'Synthetic Draws agent' } as const;
const jobId = 'synthetic-device-draws';
const lineId = 'carpet';
const otherLineId = 'materials';
const fakeTime = Date.parse('2026-12-01T12:00:00Z');

type Call = (operation: string, input?: Record<string, unknown>) => Promise<OperationAnswer>;
type Mirror = {
  subject: string;
  version: string;
  availability: 'fresh' | 'last_seen' | 'unknown';
  actions: Array<{ action: string; token: string }>;
  value: {
    saveState: LocalDraws['saveState'];
    queue: LocalDraws['queue'];
    device: DrawBook;
    saved: DrawBook;
    refusal: (NonNullable<LocalDraws['refusal']> & { laterEdits: number }) | null;
    comparison: { revision: number; saved: DrawBook; differences: string[] } | null;
    cells: Array<{ action: string; drawId: string; lineId: string; text: string; ceilingCents: number; priorBilledCents: number; message: string }>;
  };
};
type Save = { requestId: string; revision: number };
type Receipt = {
  status: string; revision?: number; cause?: { code: string; message: string }; appliedOnDevice?: boolean;
  saves?: Save[]; settled?: Save;
};

/** The receipt's outcome without its request ID and requester. */
function outcome({ requestId: _id, requestedBy: _by, ...rest }: Receipt & { requestId?: string; requestedBy?: unknown }) {
  return rest;
}

function ok<T = Record<string, unknown>>(answer: OperationAnswer) {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as T;
}

function refused(answer: OperationAnswer, code: string) {
  if (answer.ok) assert.fail(`${answer.operation} unexpectedly succeeded`);
  assert.equal(answer.error.code, code);
  return answer.error.message;
}

function entry(book: DrawBook, drawId: string, line = lineId) {
  return book.draws.find((draw) => draw.drawId === drawId)?.entries.find((item) => item.lineId === line);
}

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: fakeTime });
  const directory = mkdtempSync(join(tmpdir(), 'projects-draws-device-'));
  const jobs = createJobStore(directory);
  const server = createServer((req, res) => {
    void handleApi(jobs, req, res).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(error) }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;

  const mcpClient = new Client({ name: 'synthetic-draws-device-agent', version: '0.0.0' });
  t.after(async () => {
    await mcpClient.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  await mcpClient.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api, '--actor-label', actor.label],
  }));
  const cli: Call = (operation, input = {}) => new Promise((resolve, reject) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', operation, '--input', JSON.stringify(input)], {
      cwd: root, env: { ...process.env, PROJECTS_API: api, PROJECTS_ACTOR_LABEL: actor.label }, timeout: 30_000,
    }, (error, stdout) => {
      try {
        const answer = JSON.parse(stdout) as OperationAnswer;
        assert.equal(error?.code ?? 0, answer.ok ? 0 : 1);
        resolve(answer);
      } catch (failure) {
        reject(failure);
      }
    });
  });
  const mcp: Call = async (operation, input = {}) => {
    const reply = await mcpClient.callTool({ name: operation.replaceAll('.', '_'), arguments: input });
    const answer = reply.structuredContent as OperationAnswer;
    assert.equal(reply.isError === true, !answer.ok);
    return answer;
  };

  const now = () => new Date().toISOString();
  for (const id of [jobId, 'synthetic-unrelated-draws']) {
    const seed = (operation: string, input: Record<string, unknown>) => ok(runOperation(
      jobs, operation, { jobId: id, requestId: `${id}-${operation}`, ...input }, actor, now,
    ));
    ok(runOperation(jobs, 'job.create', { jobId: id, customerName: 'Sample Customer', siteLabel: '100 Synthetic Street' }, actor, now));
    seed('estimate.start', { baseRevision: 1 });
    seed('estimate.set_manual_cost', { baseRevision: 2, lineId, manualCostCents: 20_000 });
    seed('estimate.set_quantity', { baseRevision: 3, lineId: 'exterior-doors', quantity: 1 });
    seed('estimate.set_tax_rate', { baseRevision: 4, taxRateBps: 0 });
    seed('estimate.accept', { contingencyCents: 100_000 });
  }
  const values = new Map<string, string>();
  const backing = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  const storage = createDrawsDraftStorage(backing);
  const adapters = new Map<string, DeviceAdapter>();
  const pendingLocks = new Map<string, Promise<unknown>>();
  const lock = <T>(subject: string, run: () => Promise<T>) => {
    const work = (pendingLocks.get(subject) ?? Promise.resolve()).then(run);
    pendingLocks.set(subject, work.catch(() => {}));
    return work;
  };
  // The desktop profile is paired the way the projects CLI and a pairing link pair it.
  await pairTestProfile(api, backing);
  const bridge = (origin = api) => createDeviceBridgeClient({
    origin, storage: backing, adapters, lock,
    fetcher: (url, init) => fetch(`${api}${url}`, { ...init, headers: { ...init?.headers, origin, 'sec-fetch-site': 'same-origin' } }),
  });
  const page = bridge();
  assert.ok(page);
  let connected = true;
  const apiTransport = drawsDraftTransport((url, init) => fetch(`${api}${url}`, init));
  const transport = drawsDraftTransport((url, init) => {
    if (!connected) return Promise.reject(new Error('Draws transport cut'));
    return fetch(`${api}${url}`, init);
  });

  const paired = localFromServer(jobId, await apiTransport.read(jobId));
  const unrelated = localFromServer('synthetic-unrelated-draws', await apiTransport.read('synthetic-unrelated-draws'));
  const unrelatedEdit = enqueue(unrelated, { type: 'create_draft', drawId: 'leave-alone' }, () => 'unrelated-edit');
  assert.ok(unrelatedEdit.ok);
  assert.ok(storage.save(unrelatedEdit.record));
  let state = paired;
  let serial = 0;
  let editSerial = 0;
  assert.ok(storage.save(state));
  const access = {
    get: () => state,
    set: (record: LocalDraws) => { state = record; assert.ok(storage.save(record)); },
  };
  const controller = {
    // The mounted screen kicks its controller when a choice changes the draft.
    kick() { void controller.checkNow(); },
    async checkNow() {
      const recovered = recoverStaleSending(state, Date.now(), 0);
      if (recovered !== state) access.set(recovered);
      while (connected) {
        const outcome = await syncDrawsOnce(access, transport, { retryScheduled: false, now: Date.now });
        if (outcome !== 'sent') return;
      }
    },
  };
  const actions = createDrawsDeviceActions({
    jobId, ...access, durable: () => true, peek: () => peekDrawsDraft(jobId, backing), transport, controller: () => controller, lock,
  });
  adapters.set(actions.adapter.subject, actions.adapter);
  const queue = (command: OfflineDrawCommand) => {
    const result = enqueue(state, command, () => `page-edit-${++editSerial}`);
    if (result.ok) access.set(result.record);
    return result;
  };
  const write = async (call: Call, operation: string, input: Record<string, unknown> = {}) => {
    const baseRevision = (await apiTransport.read(jobId)).revision;
    return call(operation, { jobId, baseRevision, requestId: `other-edit-${++serial}`, ...input });
  };
  const issue = async (call: Call, drawId: string, currentCents: number) => {
    const customerId = 'synthetic-bill-to';
    ok(await call('billing.create_customer', { requestId: 'synthetic-bill-to-request', customerId, name: 'Sample Customer' }));
    ok(await write(call, 'contract.record_signed', { signedBy: 'Sample Customer', signedOn: '2026-11-30' }));
    ok(await write(call, 'draws.set_line_amount', { drawId, lineId, currentCents }));
    return ok(await write(call, 'draws.issue_draw', { drawId, billToCustomerId: customerId }));
  };
  const settle = async () => { await page.tick(); await page.settled(); await page.tick(); };
  const read = async (call: Call = mcp) => {
    const list = ok<{ subjects: Array<{ subject: string }> }>(await call('device_edits.list'));
    const subject = list.subjects.find((item) => item.subject.endsWith(`/draws/${jobId}`));
    assert.ok(subject);
    return ok<Mirror>(await call('device_edits.read', { subject: subject.subject }));
  };
  const request = (mirror: Mirror, action: string, requestId = `device-choice-${++serial}`) => {
    const offer = mirror.actions.find((item) => item.action === action);
    assert.ok(offer, `${action} in ${JSON.stringify(mirror.actions)}`);
    return { subject: mirror.subject, version: mirror.version, action: offer.action, token: offer.token, requestId };
  };
  const result = async (call: Call, receiptId: string) => ok<Receipt>(await call('device_edits.result', { receiptId }));
  const act = async (call: Call, mirror: Mirror, action: string) => {
    const input = request(mirror, action);
    ok(await call('device_edits.act', input));
    await settle();
    return result(call, input.requestId);
  };
  return {
    actions, cli, mcp, queue, write, issue, read, request, result, act, settle, controller, bridge, page, values, ...access,
    saved: () => apiTransport.read(jobId), connected: (value: boolean) => { connected = value; },
    unrelated: () => peekDrawsDraft(unrelated.jobId, backing),
  };
}

test('the mounted Draws queue stages a draft and 50%, rebases a competing save, and confirms the new request IDs once', async (t) => {
  const fx = await fixture(t);
  fx.connected(false);
  const unregister = fx.actions.register({
    kind: 'new_draw_draft', label: 'New draft',
    run: () => { assert.ok(fx.queue({ type: 'create_draft', drawId: 'local-draft' }).ok); },
  });
  await fx.settle();
  assert.equal((await fx.act(fx.cli, await fx.read(fx.mcp), 'new_draw_draft')).status, 'applied_on_device');
  unregister();
  refused(await fx.cli('draws.get_draw', { jobId, drawId: 'local-draft' }), 'unknown_draw');
  assert.ok(fx.queue({ type: 'apply_percent_complete', drawId: 'local-draft', lineId, percentCompleteBps: 5000 }).ok);
  await fx.settle();
  const pending = await fx.read(fx.mcp);
  assert.equal(entry(pending.value.device, 'local-draft')?.currentCents, 10_000);
  assert.equal(entry(pending.value.saved, 'local-draft'), undefined);
  assert.deepEqual(pending.value.queue.map(({ command, requestId }) => [command.type, requestId]), [
    ['create_draft', 'page-edit-1'], ['apply_percent_complete', 'page-edit-2'],
  ]);

  ok(await fx.write(fx.cli, 'draws.create_draft', { drawId: 'saved-elsewhere' }));
  fx.connected(true);
  const check = await fx.act(fx.mcp, pending, 'check_now');
  assert.equal(check.status, 'applied_on_device');
  const conflict = await fx.read(fx.mcp);
  assert.equal(conflict.value.saveState, 'conflict');
  assert.deepEqual(conflict.value.comparison?.differences, [
    'Draft local-draft: only on this device', 'Draft saved-elsewhere: only in the saved copy',
  ]);
  assert.equal(conflict.value.comparison?.revision, 2);
  const send = fx.request(conflict, 'send_my_edits');
  const accepted = ok(await fx.cli('device_edits.act', send));
  assert.deepEqual(ok(await fx.mcp('device_edits.act', send)), accepted);
  refused(await fx.mcp('device_edits.act', { ...send, requestId: 'second-choice' }), 'action_unavailable');
  await fx.settle();
  assert.equal((await fx.result(fx.mcp, send.requestId)).status, 'saved');
  assert.equal((await fx.result(fx.cli, send.requestId)).revision, 4);
  assert.deepEqual(ok(await fx.cli('device_edits.act', send)), accepted);
  await fx.settle();
  assert.equal((await fx.saved()).revision, 4);
  assert.equal(entry((await fx.saved()).book, 'local-draft')?.currentCents, 10_000);
  assert.equal((await fx.read()).value.queue.length, 0);
  assert.ok((await fx.saved()).book.draws.some((draw) => draw.drawId === 'saved-elsewhere'));
  const history = ok<{ data: Array<{ requestId: string; revision: number }> }>(await fx.mcp('draws.history', { jobId }));
  assert.deepEqual(history.data.slice(-2).map(({ revision }) => revision), [3, 4]);
  assert.ok(history.data.every(({ requestId }) => !requestId.startsWith('page-edit-')));
  const unrelated = fx.unrelated();
  assert.ok(unrelated && unrelated !== 'unknown');
  assert.deepEqual(unrelated.queue.map((edit) => edit.requestId), ['unrelated-edit']);
});

test('a one-cent overrun preserves the original refusal, drops only its head, and Use saved discards a separate queue', async (t) => {
  const fx = await fixture(t);
  const seedDraft = async (drawId: string) => ok(await fx.write(fx.mcp, 'draws.create_draft', { drawId }));
  await seedDraft('pending');
  await seedDraft('competing');
  fx.set(localFromServer(jobId, await fx.saved()));
  fx.connected(false);
  assert.ok(fx.queue({ type: 'set_line_amount', drawId: 'pending', lineId, currentCents: 10_000 }).ok);
  assert.ok(fx.queue({ type: 'set_line_note', drawId: 'pending', lineId: otherLineId, note: 'Leave this queued note' }).ok);
  await fx.issue(fx.cli, 'competing', 10_001);
  const expectedMessage = refused(await fx.write(fx.cli, 'draws.set_line_amount', {
    drawId: 'pending', lineId, currentCents: 10_000,
  }), 'line_ceiling_exceeded');
  fx.connected(true);
  await fx.controller.checkNow();
  await fx.settle();
  const conflict = await fx.read();
  const sent = await fx.act(fx.cli, conflict, 'send_my_edits');
  assert.equal(sent.status, 'refused');
  assert.deepEqual(sent.cause, { code: 'line_ceiling_exceeded', message: expectedMessage });
  const refusal = await fx.read(fx.cli);
  assert.deepEqual(refusal.value.refusal, { ...sent.cause, requestId: refusal.value.queue[0]?.requestId, laterEdits: 1 });
  assert.notEqual(refusal.value.refusal?.requestId, 'page-edit-1');
  assert.equal(entry(refusal.value.device, 'pending')?.currentCents, 0);
  const tail = refusal.value.queue.slice(1).map(({ requestId }) => requestId);
  const dropped = await fx.act(fx.mcp, refusal, 'drop_edit');
  const noteRevision = (await fx.saved()).revision;
  // The drop is answered once the note behind it committed, and names that write.
  assert.deepEqual(outcome(dropped), { status: 'saved', revision: noteRevision, saves: [{ requestId: tail[0], revision: noteRevision }] });
  assert.equal(entry((await fx.saved()).book, 'pending', otherLineId)?.note, 'Leave this queued note');
  assert.equal(entry((await fx.saved()).book, 'competing')?.currentCents, 10_001);

  assert.ok(fx.queue({ type: 'set_line_note', drawId: 'pending', lineId, note: 'Discard this note' }).ok);
  ok(await fx.write(fx.mcp, 'draws.set_line_note', { drawId: 'pending', lineId, note: 'Keep the saved note' }));
  await fx.controller.checkNow();
  await fx.settle();
  const secondConflict = await fx.read(fx.cli);
  assert.equal((await fx.act(fx.cli, secondConflict, 'use_saved_copy')).status, 'applied_on_device');
  assert.equal(entry((await fx.read()).value.device, 'pending')?.note, 'Keep the saved note');
  assert.equal(entry((await fx.saved()).book, 'pending', otherLineId)?.note, 'Leave this queued note');
});

test('a refused create drops its dependent edits, and a deleted draft cannot receive the queued edit', async (t) => {
  const fx = await fixture(t);
  ok(await fx.write(fx.cli, 'draws.create_draft', { drawId: 'other-draft' }));
  fx.set(localFromServer(jobId, await fx.saved()));
  fx.connected(false);
  assert.ok(fx.queue({ type: 'create_draft', drawId: 'same-draft' }).ok);
  assert.ok(fx.queue({ type: 'set_line_note', drawId: 'same-draft', lineId, note: 'Do not apply to the duplicate' }).ok);
  assert.ok(fx.queue({ type: 'set_line_note', drawId: 'other-draft', lineId, note: 'Keep this independent edit' }).ok);
  ok(await fx.write(fx.mcp, 'draws.create_draft', { drawId: 'same-draft' }));
  fx.connected(true);
  await fx.controller.checkNow();
  await fx.settle();
  const rejected = await fx.act(fx.mcp, await fx.read(), 'send_my_edits');
  assert.equal(rejected.cause?.code, 'draw_exists');
  const refusal = await fx.read();
  assert.equal(refusal.value.refusal?.laterEdits, 2);
  const independent = refusal.value.queue.find(({ command }) => 'drawId' in command && command.drawId === 'other-draft');
  assert.ok(independent);
  const dropped = await fx.act(fx.cli, refusal, 'drop_edit');
  // Dropping the create also drops the note that needed it, so only the independent note is this choice's write.
  const droppedRevision = (await fx.saved()).revision;
  assert.deepEqual(outcome(dropped), {
    status: 'saved', revision: droppedRevision, saves: [{ requestId: independent.requestId, revision: droppedRevision }],
  });
  assert.equal(entry((await fx.saved()).book, 'same-draft')?.note, undefined);
  assert.equal(entry((await fx.saved()).book, 'other-draft')?.note, 'Keep this independent edit');

  assert.ok(fx.queue({ type: 'set_line_note', drawId: 'same-draft', lineId, note: 'Do not apply after deletion' }).ok);
  ok(await fx.write(fx.cli, 'draws.remove_draft', { drawId: 'same-draft' }));
  await fx.controller.checkNow();
  await fx.settle();
  assert.equal((await fx.act(fx.cli, await fx.read(), 'send_my_edits')).cause?.code, 'unknown_draw');
  assert.equal((await fx.act(fx.mcp, await fx.read(), 'use_saved_copy')).status, 'applied_on_device');
  assert.equal((await fx.saved()).book.draws.some((draw) => draw.drawId === 'same-draft'), false);
  assert.equal(entry((await fx.saved()).book, 'other-draft')?.note, 'Keep this independent edit');
});

test('a competing issue freezes its Draw and a visible stale percent can recalculate from the current row', async (t) => {
  const fx = await fixture(t);
  const draftId = 'working';
  const issuedId = 'issued-elsewhere';
  ok(await fx.write(fx.mcp, 'draws.create_draft', { drawId: draftId }));
  ok(await fx.write(fx.mcp, 'draws.create_draft', { drawId: issuedId }));
  ok(await fx.write(fx.mcp, 'draws.apply_percent_complete', { drawId: draftId, lineId, percentCompleteBps: 5000 }));
  fx.set(localFromServer(jobId, await fx.saved()));
  assert.ok(fx.queue({ type: 'set_line_note', drawId: issuedId, lineId, note: 'Too late for the issued Draw' }).ok);
  await fx.issue(fx.mcp, issuedId, 2500);
  await fx.controller.checkNow();
  await fx.settle();
  const refusedSend = await fx.act(fx.cli, await fx.read(), 'send_my_edits');
  assert.equal(refusedSend.cause?.code, 'draw_issued_locked');
  const frozen = (await fx.saved()).book.draws.find((draw) => draw.drawId === issuedId);
  assert.equal(frozen?.status, 'issued');
  assert.equal((await fx.act(fx.mcp, await fx.read(), 'drop_edit')).status, 'applied_on_device');

  // The mounted view observes the same row and calls the real typed-field commit when asked.
  const row = drawHelperRow(shownBook(fx.get()), draftId, lineId);
  assert.equal(row.actualDrawCents, 10_000);
  assert.equal(row.percentCompleteStale, true);
  const toText = (bps: number | null) => bps === null ? '' : String(bps / 100);
  const text = toText(row.percentCompleteBps);
  let field: FieldDraft | null = null;
  const target = {
    drawId: draftId, lineId, text, percentCompleteBps: row.percentCompleteBps,
    ceilingCents: row.ceilingCents, priorBilledCents: row.priorBilledCents,
    message: 'Out of date after a later Draw.',
  };
  const stopPublishing = fx.actions.register({
    kind: 'recalculate_percent', label: 'Recalculate 50%', target,
    run: () => commitDraftField({
      read: () => field, savedText: () => text, update: (change) => { field = change(field); },
    }, {
      parse: parsePercent, saved: row.percentCompleteBps, toText, force: true, skip: (bps) => bps === null,
      send: async (bps) => {
        assert.notEqual(bps, null);
        const queued = fx.queue({ type: 'apply_percent_complete', drawId: draftId, lineId, percentCompleteBps: bps! });
        return queued.ok ? null : queued.message;
      },
    }),
  });
  await fx.settle();
  const stale = await fx.read();
  assert.equal(stale.value.cells.length, 1);
  const cell = stale.value.cells[0]!;
  assert.deepEqual(cell, { ...target, action: cell.action, text: '50', ceilingCents: 20_000, priorBilledCents: 2500 });
  assert.match(cell.action, /^recalculate_percent_/);
  assert.deepEqual(stale.value.queue, []);
  const recalculated = await fx.act(fx.mcp, stale, cell.action);
  const recalculatedRevision = (await fx.saved()).revision;
  const [recalculatedSave] = recalculated.saves ?? [];
  // Answered after its own write committed, naming that request and revision.
  assert.deepEqual(outcome(recalculated), {
    status: 'saved', revision: recalculatedRevision, saves: [{ requestId: recalculatedSave?.requestId, revision: recalculatedRevision }],
  });
  assert.match(recalculatedSave!.requestId, /^page-edit-/);
  const recalculatedHistory = ok<{ data: Save[] }>(await fx.cli('draws.history', { jobId })).data.at(-1);
  assert.deepEqual({ requestId: recalculatedHistory?.requestId, revision: recalculatedHistory?.revision }, recalculatedSave);
  stopPublishing();
  await fx.controller.checkNow();
  assert.equal(entry((await fx.saved()).book, draftId)?.currentCents, 7500);
  assert.deepEqual((await fx.saved()).book.draws.find((draw) => draw.drawId === issuedId), frozen);

  const message = 'Enter a percent from 0 to 100.';
  field = refusedDraft('101', text, message);
  fx.actions.register({
    kind: 'revert_percent', label: 'Revert', target: { ...target, text: field.text, message },
    run: () => { field = null; },
  });
  await fx.settle();
  const revert = await fx.read(fx.cli);
  const [revertCell] = revert.value.cells;
  assert.equal(revert.value.cells.length, 1);
  assert.match(revertCell!.action, /^revert_percent_/);
  assert.equal(revertCell!.text, '101');
  assert.equal(revertCell!.message, message);
  const revision = (await fx.saved()).revision;
  assert.equal((await fx.act(fx.cli, revert, revertCell!.action)).status, 'applied_on_device');
  assert.equal(field, null);
  assert.equal((await fx.saved()).revision, revision);
});

test('a changed device, failed scan, expired choice and replacement page cannot apply a stale Draws action', async (t) => {
  const fx = await fixture(t);
  assert.equal(fx.bridge('http://192.0.2.1:55000'), null);
  fx.connected(false);
  let runs = 0;
  const sameButton = {
    kind: 'new_draw_draft' as const, label: 'New draft',
    run: () => { runs += 1; assert.ok(fx.queue({ type: 'create_draft', drawId: 'user-changed-state' }).ok); },
  };
  fx.actions.register(sameButton);
  await fx.settle();
  const current = await fx.read();
  const queued = fx.request(current, 'new_draw_draft');
  ok(await fx.cli('device_edits.act', queued));
  await fx.actions.chooseScreen(sameButton);
  await fx.settle();
  assert.equal((await fx.result(fx.mcp, queued.requestId)).cause?.code, 'device_state_changed');
  assert.equal(runs, 1);
  assert.deepEqual(shownBook(fx.get()).draws.map((draw) => draw.drawId), ['user-changed-state']);

  const key = [...fx.values.keys()].find((item) => item.endsWith(`:${jobId}`))!;
  const original = fx.values.get(key)!;
  fx.values.set(key, 'unreadable');
  await fx.settle();
  const unknown = await fx.read();
  assert.deepEqual([unknown.availability, unknown.actions], ['unknown', []]);
  assert.equal(ok<{ status: string }>(await fx.mcp('device_edits.list')).status, 'unknown');
  assert.equal(fx.values.get(key), 'unreadable');
  fx.values.set(key, original);
  await fx.settle();

  const expiring = fx.request(await fx.read(), 'new_draw_draft');
  ok(await fx.mcp('device_edits.act', expiring));
  t.mock.timers.tick(4000);
  const lastSeen = await fx.read(fx.cli);
  assert.deepEqual([lastSeen.availability, lastSeen.actions], ['last_seen', []]);
  assert.deepEqual(lastSeen.value.device.draws.map((draw) => draw.drawId), ['user-changed-state']);
  const replacement = fx.bridge();
  assert.ok(replacement);
  await replacement.tick();
  assert.equal(replacement.settled(), null);
  t.mock.timers.tick(6000);
  await fx.page.tick();
  assert.equal(fx.page.settled(), null);
  assert.equal((await fx.result(fx.cli, expiring.requestId)).status, 'expired');
  assert.equal(runs, 1);
  assert.equal(fx.get().queue.length, 1);
  await fx.page.close();
  await replacement.close();
  assert.equal((await fx.read()).availability, 'last_seen');
});
