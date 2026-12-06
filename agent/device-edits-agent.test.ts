import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { findOperation, type OperationAnswer } from '../server/operations.ts';
import { createDeviceBridgeClient, type DeviceAdapter } from '../src/offline/device-edits-bridge.ts';
import { pairTestProfile } from '../src/offline/device-pairing-fixture.ts';
import { createScheduleDeviceActions } from '../src/offline/schedule-device-edits.ts';
import { httpScheduleTransport } from '../src/schedule/http-transport.ts';
import type { ScheduleDocument } from '../src/schedule/model.ts';
import { editLocal, localFromNewSchedule, localFromServer, type LocalSchedule } from '../src/schedule/offline-draft.ts';
import { createScheduleDraftStorage, type KeyValueStorage } from '../src/schedule/storage.ts';
import { createScheduleSyncController, syncScheduleOnce, type ScheduleTransport } from '../src/schedule/sync.ts';
import { findScheduleTemplate, startFromTemplate } from '../src/schedule/templates.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const label = 'Synthetic Device Agent';
const requestedBy = { kind: 'agent', label };
type Call = (operation: string, input?: Record<string, unknown>) => Promise<OperationAnswer>;
type DraftRead = {
  subject: string; version: string; availability: string;
  actions: Array<{ action: string; token: string }>;
  value: {
    saveState: string; device: ScheduleDocument; pending: LocalSchedule['pending']; refusal: LocalSchedule['refusal'];
    comparison: { revision: number; saved: ScheduleDocument; differences: string[] };
  };
};

function ok<T = Record<string, unknown>>(answer: OperationAnswer) {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as T;
}

function refusal(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false);
  if (!answer.ok) assert.equal(answer.error.code, code);
}

function memory(): KeyValueStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
}

async function fixture(
  t: TestContext,
  observeDeviceResponse?: (url: string, status: number) => void,
  /** Pass the page's device request through, or replace its answer (for example, lose it after it landed). */
  deviceFetch?: (url: string, real: () => Promise<Response>) => Promise<Response>,
) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-device-agent-'));
  const store = createJobStore(directory);
  const server = createServer((req, res) => {
    void handleApi(store, req, res).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(error) }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const child = new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api, '--actor-label', label],
  });
  const mcpClient = new Client({ name: 'synthetic-device-agent', version: '0.0.0' });
  t.after(async () => {
    await mcpClient.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  await mcpClient.connect(child);
  const cli: Call = (operation, input = {}) => new Promise((resolve, reject) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', operation, '--input', JSON.stringify(input)], {
      cwd: root, env: { ...process.env, PROJECTS_API: api, PROJECTS_ACTOR_LABEL: label }, timeout: 10_000,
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
    const tool = findOperation(operation);
    assert.ok(tool);
    const reply = await mcpClient.callTool({ name: tool.tool, arguments: input });
    const answer = reply.structuredContent as OperationAnswer;
    assert.equal(reply.isError === true, !answer.ok);
    return answer;
  };
  const backing = memory();
  const adapters = new Map<string, DeviceAdapter>();
  const appTransport = httpScheduleTransport((url, init) => fetch(`${api}${url}`, init));
  const lock = async <T>(_subject: string, run: () => Promise<T>) => run();
  // The desktop profile is paired the way the projects CLI and a pairing link pair it.
  await pairTestProfile(api, backing);
  const bridge = (origin = api) => createDeviceBridgeClient({
    origin, storage: backing, adapters, lock,
    fetcher: async (url, init) => {
      const real = () => fetch(`${api}${url}`, { ...init, headers: { ...init?.headers, origin, 'sec-fetch-site': 'same-origin' } });
      const response = await (deviceFetch ? deviceFetch(String(url), real) : real());
      observeDeviceResponse?.(String(url), response.status);
      return response;
    },
    // Deliver a held finish again without waiting the page's real poll interval.
    wait: () => new Promise((resolve) => setImmediate(resolve)),
  });
  const page = bridge();
  assert.ok(page);
  return { cli, mcp, backing, adapters, appTransport, page, bridge, api, directory };
}

function mount(t: TestContext, fx: Awaited<ReturnType<typeof fixture>>, initial: LocalSchedule, transport = fx.appTransport) {
  const { jobId } = initial;
  const storage = createScheduleDraftStorage(fx.backing);
  let record: LocalSchedule | null = initial;
  storage.save(initial);
  const access = {
    get: () => record,
    set: (next: LocalSchedule) => {
      record = next;
      assert.equal(storage.save(next), true);
    },
  };
  const controller = createScheduleSyncController(access, transport);
  t.after(() => controller.dispose());
  const actions = createScheduleDeviceActions({
    jobId, storage, transport, ...access,
    clear: () => { storage.remove(jobId); record = null; },
    emptyKnown: () => true, volatile: () => false, controller: () => controller, notice: () => {},
  });
  fx.adapters.clear();
  fx.adapters.set(actions.adapter.subject, actions.adapter);
  return { ...access, storage, actions };
}

async function seed(call: Call, transport: ScheduleTransport, jobId: string) {
  ok(await call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '1 Synthetic Street' }));
  ok(await call('schedule.start', { jobId, anchorDate: '2027-03-01' }));
  const saved = await transport.read(jobId);
  assert.ok(saved);
  return localFromServer(jobId, saved);
}

function rename(record: LocalSchedule, name: string) {
  return editLocal(record, { kind: 'rename', taskId: 'excavation', name });
}

function excavation(document: ScheduleDocument) {
  return document.tasks.find((task) => task.taskId === 'excavation')?.name;
}

function inputFor(read: DraftRead, action: string, requestId: string) {
  const offer = read.actions.find((item) => item.action === action);
  assert.ok(offer, action);
  return { subject: read.subject, version: read.version, action, token: offer.token, requestId };
}

async function readDraft(fx: Awaited<ReturnType<typeof fixture>>, call: Call, jobId: string) {
  await fx.page.tick();
  const list = ok<{ status: string; subjects: Array<{ subject: string }> }>(await call('device_edits.list'));
  const subject = list.subjects.find((entry) => entry.subject.endsWith(`/schedule/${jobId}`));
  assert.ok(subject);
  return ok<DraftRead>(await call('device_edits.read', { subject: subject.subject }));
}

test('the device mailbox settles real Schedule conflicts via CLI and MCP once, with the chosen revisions and all tasks', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const fx = await fixture(t);
  assert.deepEqual(ok(await fx.cli('device_edits.list')), { status: 'unknown', subjects: [] });
  assert.equal(fx.bridge('https://projects.example.test'), null);
  for (const { origin, site } of [
    { origin: null, site: 'same-origin' },
    { origin: 'https://projects.example.test', site: 'same-origin' },
    { origin: 'http://127.0.0.1:1', site: 'same-site' },
    { origin: fx.api, site: null },
  ]) {
    const answer = await fetch(`${fx.api}/api/device-page/exchange`, {
      method: 'POST', body: '{}', headers: {
        'content-type': 'application/json',
        ...(origin ? { origin } : {}),
        ...(site ? { 'sec-fetch-site': site } : {}),
      },
    });
    assert.equal(answer.status, 403);
    await answer.text();
  }
  assert.deepEqual(ok(await fx.mcp('device_edits.list')), { status: 'unknown', subjects: [] });

  for (const keep of [true, false]) {
    const jobId = keep ? 'SYN-DEVICE-KEEP' : 'SYN-DEVICE-SAVED';
    const local = await seed(fx.cli, fx.appTransport, jobId);
    const held = mount(t, fx, rename(local, 'Device excavation'));
    const pending = await readDraft(fx, fx.mcp, jobId);
    assert.equal(pending.value.saveState, 'local');
    assert.equal(excavation(pending.value.device), 'Device excavation');
    assert.equal(pending.value.pending?.sentOnce, false);
    assert.deepEqual(pending.actions, []);
    ok(await fx.cli('schedule.task.rename', { jobId, taskId: 'excavation', name: 'Saved excavation', baseRevision: 1, requestId: `${jobId}-compete` }));
    await syncScheduleOnce({ get: () => held.get()!, set: held.set }, fx.appTransport, { retryScheduled: false });
    const read = await readDraft(fx, keep ? fx.mcp : fx.cli, jobId);
    assert.equal(read.availability, 'fresh');
    assert.notEqual(read.version, pending.version);
    assert.equal(excavation(read.value.device), 'Device excavation');
    assert.equal(excavation(read.value.comparison.saved), 'Saved excavation');
    assert.equal(read.value.comparison.revision, 2);
    assert.deepEqual(read.value.comparison.differences, ['Device excavation: renamed "Saved excavation"']);

    const act = keep ? fx.cli : fx.mcp;
    const other = keep ? fx.mcp : fx.cli;
    const input = inputFor(read, keep ? 'keep_device_copy' : 'use_saved_copy', `${jobId}-choose`);
    refusal(await other('device_edits.act', { ...input, version: pending.version }), 'device_state_changed');
    refusal(await other('device_edits.act', { ...input, token: 'other.token' }), 'wrong_session');
    refusal(await other('device_edits.act', { ...input, action: 'delete_schedule' }), 'action_unavailable');
    const accepted = ok(await act('device_edits.act', input));
    assert.equal(accepted.status, 'accepted');
    assert.equal(ok(await other('device_edits.result', { receiptId: input.requestId })).status, 'waiting');
    assert.deepEqual(ok(await other('device_edits.act', input)), accepted);
    refusal(await other('device_edits.act', { ...input, action: 'other' }), 'request_id_reused');
    const actorReplay = await fetch(`${fx.api}/api/operations/device_edits.act`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input, actor: { kind: 'agent', label: 'Another Synthetic Agent' } }),
    });
    refusal(await actorReplay.json() as OperationAnswer, 'request_id_reused');
    refusal(await other('device_edits.act', { ...input, requestId: `${jobId}-second` }), 'action_unavailable');
    await fx.page.tick();
    await fx.page.settled();
    const result = ok(await other('device_edits.result', { receiptId: input.requestId }));
    assert.deepEqual(result, keep
      ? { requestId: input.requestId, requestedBy, status: 'saved', revision: 3 }
      : { requestId: input.requestId, requestedBy, status: 'applied_on_device' });
    const saved = await fx.appTransport.read(jobId);
    assert.ok(saved);
    assert.deepEqual(saved.history.map(({ revision }) => revision), keep ? [1, 2, 3] : [1, 2]);
    assert.equal(excavation(saved.document), keep ? 'Device excavation' : 'Saved excavation');
    assert.deepEqual(saved.document.tasks.map(({ taskId }) => taskId), local.document.tasks.map(({ taskId }) => taskId));
    assert.equal(held.get()?.saveState, 'synced');
    assert.deepEqual(held.storage.peek(jobId), held.get());
    assert.deepEqual(ok(await act('device_edits.act', input)), accepted);
    await fx.page.tick();
    assert.equal(fx.page.settled(), null);
  }
});

test('a final mailbox receipt that stays held is delivered again only within the page budget, never confirms or repeats a saved Schedule mutation, and ends unknown', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const finishResponses: number[] = [];
  const fx = await fixture(t, (url, status) => {
    if (url === '/api/device-page/finish') finishResponses.push(status);
  });
  const jobId = 'SYN-DEVICE-RECEIPT';
  const local = await seed(fx.cli, fx.appTransport, jobId);
  const held = mount(t, fx, rename(local, 'Device excavation'));
  ok(await fx.cli('schedule.task.rename', { jobId, taskId: 'excavation', name: 'Saved excavation', baseRevision: 1 }));
  await syncScheduleOnce({ get: () => held.get()!, set: held.set }, fx.appTransport, { retryScheduled: false });
  const read = await readDraft(fx, fx.mcp, jobId);
  const input = inputFor(read, 'keep_device_copy', 'device-receipt-save');
  const accepted = ok(await fx.cli('device_edits.act', input));

  const path = join(fx.directory, 'device-edits.json');
  const renameFile = fs.renameSync;
  const priorReceipts: Buffer[] = [];
  const blocked = t.mock.method(fs, 'renameSync', (stage: fs.PathLike, destination: fs.PathLike) => {
    if (destination === path) {
      const next = JSON.parse(readFileSync(stage, 'utf8')) as { receipts: { command: { requestId: string }; outcome?: { status: string } }[] };
      if (next.receipts.some((receipt) => receipt.command.requestId === input.requestId && receipt.outcome?.status === 'saved')) {
        priorReceipts.push(readFileSync(path));
        throw Object.assign(new Error('synthetic final receipt lock'), { code: 'EBUSY' });
      }
    }
    renameFile(stage, destination);
  });
  syncBuiltinESMExports();
  t.after(() => {
    blocked.mock.restore();
    syncBuiltinESMExports();
  });

  await fx.page.tick();
  await fx.page.settled();
  // The held final receipt is a named, path-free refusal: nothing was recorded. The page sends the same finish again
  // up to its limit (the first delivery and eight more), each through the store's five bounded rename attempts.
  assert.deepEqual(finishResponses, Array(9).fill(423));
  assert.equal(priorReceipts.length, 45);
  for (const prior of priorReceipts) assert.deepEqual(readFileSync(path), prior);
  const saved = await fx.appTransport.read(jobId);
  assert.ok(saved);
  assert.deepEqual(saved.history.map(({ revision }) => revision), [1, 2, 3]);
  assert.equal(excavation(saved.document), 'Device excavation');
  const resultInput = { receiptId: input.requestId };
  // Applied on the device, but the finish was never recorded: the receipt stays unfinished, never the final status.
  const { status, appliedOnDevice } = ok<{ status: string; appliedOnDevice?: boolean }>(await fx.mcp('device_edits.result', resultInput));
  assert.deepEqual({ status, appliedOnDevice }, { status: 'claimed', appliedOnDevice: true });
  // An unrecorded finish leaves the session's subject as it was; the claimed choice still holds the subject, so no other
  // choice can be accepted on it while its outcome is outstanding.
  const mirror = ok<DraftRead>(await fx.mcp('device_edits.read', { subject: input.subject }));
  assert.equal(mirror.availability, 'fresh');
  refusal(await fx.cli('device_edits.act', { ...input, requestId: 'device-receipt-other' }), 'action_unavailable');
  assert.deepEqual(ok(await fx.cli('device_edits.act', input)), accepted);
  await fx.page.tick();
  assert.equal(fx.page.settled(), null);
  assert.deepEqual(finishResponses, Array(9).fill(423), 'no further delivery once the budget is spent');
  t.mock.timers.tick(90_001);
  assert.deepEqual(ok(await fx.mcp('device_edits.result', resultInput)), {
    requestId: input.requestId, requestedBy, status: 'outcome_unknown', appliedOnDevice: true,
  });
  assert.equal((await fx.appTransport.read(jobId))?.revision, 3);
});

test('a changed store or saved comparison refuses the claim and expired or closed sessions cannot replay it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const fx = await fixture(t);
  const jobId = 'SYN-DEVICE-STALE';
  const local = await seed(fx.cli, fx.appTransport, jobId);
  const held = mount(t, fx, rename(local, 'Device excavation'));
  ok(await fx.cli('schedule.task.rename', { jobId, taskId: 'excavation', name: 'Saved excavation', baseRevision: 1 }));
  await syncScheduleOnce({ get: () => held.get()!, set: held.set }, fx.appTransport, { retryScheduled: false });
  let read = await readDraft(fx, fx.mcp, jobId);
  const pending = inputFor(read, 'use_saved_copy', 'other-tab-moved');
  ok(await fx.cli('device_edits.act', pending));
  const otherTab = rename(held.get()!, 'Other tab changed excavation');
  held.storage.save(otherTab); // A second tab wrote the store; its event has not reached the page that claims.
  await fx.page.tick();
  await fx.page.settled();
  const result = ok(await fx.mcp('device_edits.result', { receiptId: pending.requestId }));
  assert.equal(result.status, 'refused');
  assert.equal((result.cause as { code: string }).code, 'device_state_changed');
  assert.equal(excavation((held.storage.peek(jobId) as LocalSchedule).document), 'Other tab changed excavation');

  held.set(otherTab);
  read = await readDraft(fx, fx.mcp, jobId);
  const comparison = inputFor(read, 'use_saved_copy', 'saved-comparison-moved');
  ok(await fx.cli('device_edits.act', comparison));
  ok(await fx.cli('schedule.task.rename', { jobId, taskId: 'excavation', name: 'Later saved excavation', baseRevision: 2 }));
  await fx.page.tick();
  await fx.page.settled();
  const moved = ok(await fx.cli('device_edits.result', { receiptId: comparison.requestId }));
  assert.equal(moved.status, 'refused');
  assert.equal((moved.cause as { code: string }).code, 'device_state_changed');

  read = await readDraft(fx, fx.cli, jobId);
  const expiring = inputFor(read, 'keep_device_copy', 'expiry');
  ok(await fx.mcp('device_edits.act', expiring));
  t.mock.timers.tick(10_001);
  await fx.page.tick();
  assert.equal(fx.page.settled(), null);
  assert.equal(ok(await fx.cli('device_edits.result', { receiptId: expiring.requestId })).status, 'expired');
  await fx.page.close();
  const last = ok<DraftRead>(await fx.mcp('device_edits.read', { subject: read.subject }));
  assert.equal(last.availability, 'last_seen');
  assert.deepEqual(last.actions, []);
  refusal(await fx.mcp('device_edits.act', { ...expiring, requestId: 'closed-page' }), 'device_not_live');
  const otherPage = fx.bridge();
  assert.ok(otherPage);
  await otherPage.tick();
  assert.equal(otherPage.settled(), null);
  assert.equal((await fx.appTransport.read(jobId))?.revision, 3);
  assert.equal(held.get()?.saveState, 'conflict');
});

test('Schedule reports its original refusal, retries once with a fresh ID, drops an unsaved first create and checks a lost reply', async (t) => {
  const fx = await fixture(t);
  const refused = { kind: 'refused', code: 'synthetic_refusal', message: 'Original synthetic refusal.' } as const;
  const jobId = 'SYN-DEVICE-REFUSAL';
  const local = await seed(fx.cli, fx.appTransport, jobId);
  const held = mount(t, fx, rename(local, 'Retry excavation'));
  const initialId = held.get()?.pending?.requestId;
  await syncScheduleOnce({ get: () => held.get()!, set: held.set }, { ...fx.appTransport, save: async () => refused }, { retryScheduled: false });
  let read = await readDraft(fx, fx.mcp, jobId);
  assert.deepEqual(read.value.refusal, { code: refused.code, message: refused.message });
  let input = inputFor(read, 'send_again', 'send-again');
  ok(await fx.cli('device_edits.act', input));
  await fx.page.tick();
  await fx.page.settled();
  assert.equal(ok(await fx.mcp('device_edits.result', { receiptId: input.requestId })).status, 'saved');
  const saved = await fx.appTransport.read(jobId);
  assert.equal(saved?.revision, 2);
  assert.notEqual(saved?.history[1]?.requestId, initialId);
  assert.equal(excavation(saved!.document), 'Retry excavation');

  const lostTransport: ScheduleTransport = {
    ...fx.appTransport,
    save: async (request) => {
      await fx.appTransport.save(request);
      throw new Error('Synthetic lost response');
    },
  };
  held.set(rename(held.get()!, 'Lost reply excavation'));
  await syncScheduleOnce({ get: () => held.get()!, set: held.set }, lostTransport, { retryScheduled: false });
  assert.equal(held.get()?.saveState, 'uncertain');
  read = await readDraft(fx, fx.cli, jobId);
  input = inputFor(read, 'check_now', 'check-lost-reply');
  ok(await fx.mcp('device_edits.act', input));
  await fx.page.tick();
  await fx.page.settled();
  assert.deepEqual(ok(await fx.cli('device_edits.result', { receiptId: input.requestId })), {
    requestId: 'check-lost-reply', requestedBy, status: 'saved', revision: 3,
  });
  assert.equal((await fx.appTransport.read(jobId))?.history.length, 3);

  const emptyId = 'SYN-DEVICE-NO-SAVED';
  ok(await fx.cli('job.create', { jobId: emptyId, customerName: 'Synthetic Customer', siteLabel: '2 Synthetic Street' }));
  const template = findScheduleTemplate('house-build-starter')!;
  const empty = mount(t, fx, localFromNewSchedule(emptyId, startFromTemplate(template, emptyId, null)), {
    ...fx.appTransport, save: async () => refused,
  });
  await syncScheduleOnce({ get: () => empty.get()!, set: empty.set }, { ...fx.appTransport, save: async () => refused }, { retryScheduled: false });
  read = await readDraft(fx, fx.mcp, emptyId);
  input = inputFor(read, 'send_again', 'refused-again');
  ok(await fx.cli('device_edits.act', input));
  await fx.page.tick();
  await fx.page.settled();
  assert.deepEqual(ok(await fx.mcp('device_edits.result', { receiptId: input.requestId })), {
    requestId: 'refused-again', requestedBy, status: 'refused', cause: { code: refused.code, message: refused.message },
  });

  read = await readDraft(fx, fx.mcp, emptyId);
  input = inputFor(read, 'use_saved_after_refusal', 'drop-first-create');
  ok(await fx.mcp('device_edits.act', input));
  await fx.page.tick();
  await fx.page.settled();
  assert.equal(ok(await fx.cli('device_edits.result', { receiptId: input.requestId })).status, 'applied_on_device');
  assert.equal(empty.storage.peek(emptyId), null);
  assert.equal(await fx.appTransport.read(emptyId), null);
  assert.equal((await fx.appTransport.read(jobId))?.revision, 3);
});

test('a final mailbox receipt held for a while is delivered by the same live page: the original saved revision, one Schedule save, no second claim', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const deviceCalls: string[] = [];
  const fx = await fixture(t, (url, status) => { deviceCalls.push(`${url} ${status}`); });
  const jobId = 'SYN-DEVICE-RETRY';
  const local = await seed(fx.cli, fx.appTransport, jobId);
  const held = mount(t, fx, rename(local, 'Device excavation'));
  ok(await fx.cli('schedule.task.rename', { jobId, taskId: 'excavation', name: 'Saved excavation', baseRevision: 1 }));
  await syncScheduleOnce({ get: () => held.get()!, set: held.set }, fx.appTransport, { retryScheduled: false });
  const read = await readDraft(fx, fx.mcp, jobId);
  const input = inputFor(read, 'keep_device_copy', 'device-retry-save');
  ok(await fx.cli('device_edits.act', input));

  // Windows holds the mailbox for the first two finish deliveries, then lets go.
  const path = join(fx.directory, 'device-edits.json');
  const renameFile = fs.renameSync;
  let heldFinishes = 0;
  const blocked = t.mock.method(fs, 'renameSync', (stage: fs.PathLike, destination: fs.PathLike) => {
    if (destination === path) {
      const next = JSON.parse(readFileSync(stage, 'utf8')) as { receipts: { command: { requestId: string }; outcome?: { status: string } }[] };
      if (next.receipts.some((receipt) => receipt.command.requestId === input.requestId && receipt.outcome?.status === 'saved') && heldFinishes < 10) {
        heldFinishes += 1;
        throw Object.assign(new Error('synthetic final receipt lock'), { code: 'EBUSY' });
      }
    }
    renameFile(stage, destination);
  });
  syncBuiltinESMExports();
  t.after(() => {
    blocked.mock.restore();
    syncBuiltinESMExports();
  });

  await fx.page.tick();
  await fx.page.settled();
  assert.deepEqual(deviceCalls.filter((call) => call.startsWith('/api/device-page/finish')),
    ['/api/device-page/finish 423', '/api/device-page/finish 423', '/api/device-page/finish 200']);
  assert.equal(deviceCalls.filter((call) => call.startsWith('/api/device-page/claim')).length, 1, 'claimed once');
  const saved = await fx.appTransport.read(jobId);
  assert.ok(saved);
  assert.deepEqual(saved.history.map(({ revision }) => revision), [1, 2, 3], 'one device save');
  const savedBytes = JSON.stringify(saved);
  assert.deepEqual(ok(await fx.mcp('device_edits.result', { receiptId: input.requestId })), {
    requestId: input.requestId, requestedBy, status: 'saved', revision: 3,
  });
  assert.equal(JSON.stringify(await fx.appTransport.read(jobId)), savedBytes, 'the saved Schedule is unchanged by the delivery');
});

test('a finish that landed but whose answer was lost is sent again as a no-op, and the result keeps the first saved revision', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const finishes: { status: number }[] = [];
  let lose = true;
  const fx = await fixture(t, undefined, async (url, real) => {
    const response = await real();
    if (url === '/api/device-page/finish') {
      finishes.push({ status: response.status });
      if (lose) {
        lose = false;
        await response.text();
        throw new TypeError('synthetic lost answer');
      }
    }
    return response;
  });
  const jobId = 'SYN-DEVICE-LOST';
  const local = await seed(fx.cli, fx.appTransport, jobId);
  const held = mount(t, fx, rename(local, 'Device excavation'));
  ok(await fx.cli('schedule.task.rename', { jobId, taskId: 'excavation', name: 'Saved excavation', baseRevision: 1 }));
  await syncScheduleOnce({ get: () => held.get()!, set: held.set }, fx.appTransport, { retryScheduled: false });
  const read = await readDraft(fx, fx.mcp, jobId);
  const input = inputFor(read, 'keep_device_copy', 'device-lost-answer');
  ok(await fx.cli('device_edits.act', input));
  const path = join(fx.directory, 'device-edits.json');
  await fx.page.tick();
  await fx.page.settled();
  assert.deepEqual(finishes.map(({ status }) => status), [200, 200], 'the lost first answer, then a no-op repeat');
  const recorded = readFileSync(path);
  assert.deepEqual(ok(await fx.mcp('device_edits.result', { receiptId: input.requestId })), {
    requestId: input.requestId, requestedBy, status: 'saved', revision: 3,
  });
  assert.deepEqual(readFileSync(path), recorded);
  assert.deepEqual((await fx.appTransport.read(jobId))?.history.map(({ revision }) => revision), [1, 2, 3], 'one device save');
});
