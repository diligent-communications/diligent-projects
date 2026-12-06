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
import { runOperation, type OperationAnswer } from '../server/operations.ts';
import { createDrawsDraftStorage, peekDrawsDraft } from '../src/draws/draft-storage.ts';
import { createDrawsSyncController, drawsDraftTransport, syncDrawsOnce, type DrawsTransport } from '../src/draws/draft-sync.ts';
import type { DrawBook } from '../src/draws/model.ts';
import { enqueue, localFromServer, markSending, type LocalDraws, type OfflineDrawCommand } from '../src/draws/offline-draft.ts';
import { createDeviceBridgeClient, type DeviceAdapter, type DeviceInventory } from '../src/offline/device-edits-bridge.ts';
import { pairTestProfile } from '../src/offline/device-pairing-fixture.ts';
import { createDrawsDeviceActions } from '../src/offline/draws-device-edits.ts';
import { createDrawsProfile, storedDrawsJobs } from '../src/offline/draws-profile.ts';
import type { KeyValueStorage } from '../src/offline/device-storage.ts';

// B4, Draws: a Draws draft stored by this paired browser profile is listed and its queue settled by an agent while the
// person is on another screen, with the queue choices the Draws screen offers. The shell owns it only while no Draws
// screen for the job is open in any tab, holds a sync controller only while a choice runs, and never moves the
// person's screen. New draft and the percent field choices stay with the open screen. Synthetic data only.

const root = fileURLToPath(new URL('..', import.meta.url));
const label = 'Synthetic Draws Profile Agent';
const actor = { kind: 'agent', label } as const;
const requestedBy = actor;
const lineId = 'carpet';
const otherLineId = 'materials';
const fakeTime = Date.parse('2026-12-04T12:00:00Z');

type Call = (operation: string, input?: Record<string, unknown>) => Promise<OperationAnswer>;
type Mirror = {
  subject: string; version: string; availability: string;
  actions: Array<{ action: string; token: string }>;
  value: {
    jobId: string; saveState: string; baseRevision: number; queue: LocalDraws['queue'];
    device: DrawBook; saved: DrawBook;
    refusal: { code: string; message: string; requestId: string; laterEdits: number } | null;
    comparison: { revision: number; differences: string[] } | null;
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

function hasDraw(book: DrawBook, drawId: string) {
  return book.draws.some((draw) => draw.drawId === drawId);
}

function note(book: DrawBook, drawId: string, line = lineId) {
  return book.draws.find((draw) => draw.drawId === drawId)?.entries.find((entry) => entry.lineId === line)?.note;
}

/** One browser profile's localStorage, shared by every tab, with its keys listable as the shell lists them. */
function profileStorage() {
  const values = new Map<string, string>();
  const backing: KeyValueStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
  return { values, backing, keys: () => [...values.keys()] };
}

/**
 * Web Locks as the shell uses them: a mounted screen holds its subject in shared mode in some tab, and a background
 * choice takes it exclusively only when no screen holds it.
 */
function screenLocks() {
  const open = new Set<string>();
  const running = new Set<string>();
  return {
    open, running,
    openScreens: async () => new Set(open),
    withoutScreen: async <T>(subject: string, run: (held: boolean) => Promise<T>) => {
      if (open.has(subject) || running.has(subject)) return run(false);
      running.add(subject);
      try {
        return await run(true);
      } finally {
        running.delete(subject);
      }
    },
  };
}

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: fakeTime });
  const directory = mkdtempSync(join(tmpdir(), 'projects-draws-profile-'));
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
  const mcpClient = new Client({ name: 'synthetic-draws-profile-agent', version: '0.0.0' });
  t.after(async () => {
    await mcpClient.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  await mcpClient.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api, '--actor-label', label],
  }));
  const cli: Call = (operation, input = {}) => new Promise((resolve, reject) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', operation, '--input', JSON.stringify(input)], {
      cwd: root, env: { ...process.env, PROJECTS_API: api, PROJECTS_ACTOR_LABEL: label }, timeout: 30_000,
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
  const profile = profileStorage();
  const storage = createDrawsDraftStorage(profile.backing);
  const appTransport = drawsDraftTransport((url, init) => fetch(`${api}${url}`, init));
  const locks = screenLocks();
  const lock = async <T>(_subject: string, run: () => Promise<T>) => run();

  /** A job with an accepted estimate, so it has a Draw book; its Draws draft is stored synced on this device. */
  const seed = async (jobId: string) => {
    const now = () => new Date().toISOString();
    const run = (operation: string, input: Record<string, unknown>) => ok(runOperation(
      store, operation, { jobId, requestId: `${jobId}-${operation}`, ...input }, actor, now,
    ));
    ok(runOperation(store, 'job.create', { jobId, customerName: 'Sample Customer', siteLabel: '100 Synthetic Street' }, actor, now));
    run('estimate.start', { baseRevision: 1 });
    run('estimate.set_manual_cost', { baseRevision: 2, lineId, manualCostCents: 20_000 });
    run('estimate.set_quantity', { baseRevision: 3, lineId: 'exterior-doors', quantity: 1 });
    run('estimate.set_tax_rate', { baseRevision: 4, taxRateBps: 0 });
    run('estimate.accept', { contingencyCents: 100_000 });
    const record = localFromServer(jobId, await appTransport.read(jobId));
    assert.ok(storage.save(record));
    return record;
  };
  let serial = 0;
  /** A saved write from elsewhere (another device or an agent), on the latest saved revision. */
  const write = async (call: Call, jobId: string, operation: string, input: Record<string, unknown> = {}) => {
    const baseRevision = (await appTransport.read(jobId)).revision;
    return ok(await call(operation, { jobId, baseRevision, requestId: `${jobId}-other-${++serial}`, ...input }));
  };
  /** Queue the person's offline edits on the stored draft, as the Draws screen does with no connection. */
  const queue = (jobId: string, commands: OfflineDrawCommand[]) => {
    let record = peekDrawsDraft(jobId, profile.backing);
    assert.ok(record && record !== 'unknown');
    for (const command of commands) {
      const queued = enqueue(record, command, () => `${jobId}-page-${++serial}`);
      assert.ok(queued.ok, JSON.stringify(queued));
      record = queued.record;
    }
    assert.ok(storage.save(record));
    return record;
  };
  /** One drain of the stored queue, as the screen's last send left it before the person moved on. */
  const syncOnce = async (jobId: string) => {
    let record = peekDrawsDraft(jobId, profile.backing) as LocalDraws;
    await syncDrawsOnce({ get: () => record, set: (next) => { record = next; assert.ok(storage.save(next)); } }, appTransport, { retryScheduled: false });
    return record;
  };

  // The desktop profile is paired the way the projects CLI and a pairing link pair it.
  await pairTestProfile(api, profile.backing);
  /** A tab of the paired profile: its mounted screens, and the shell inventory when it is the elected shell tab. */
  const tab = (shell?: { transport?: DrawsTransport }) => {
    const adapters = new Map<string, DeviceAdapter>();
    const inventory: DeviceInventory | undefined = shell && createDrawsProfile({
      peek: (jobId) => peekDrawsDraft(jobId, profile.backing), save: (record) => storage.save(record), durable: true,
      keys: profile.keys, transport: shell.transport ?? appTransport,
      openScreens: locks.openScreens, withoutScreen: locks.withoutScreen,
    });
    const page = createDeviceBridgeClient({
      origin: api, storage: profile.backing, adapters, inventory, lock,
      fetcher: (url, init) => fetch(`${api}${url}`, { ...init, headers: { ...init?.headers, origin: api, 'sec-fetch-site': 'same-origin' } }),
      wait: () => new Promise((resolve) => setImmediate(resolve)),
    });
    assert.ok(page);
    return { page, adapters };
  };

  /** A Draws screen mounted in a tab: the workspace's adapter, its controller and its shared screen hold. */
  const mountScreen = (t2: TestContext, adapters: Map<string, DeviceAdapter>, jobId: string, transport: DrawsTransport = appTransport) => {
    const loaded = storage.load(jobId);
    assert.equal(loaded.status, 'loaded');
    let record = (loaded as { record: LocalDraws }).record;
    const access = {
      get: () => record,
      set: (next: LocalDraws) => {
        record = next;
        assert.ok(storage.save(next));
      },
    };
    const controller = createDrawsSyncController(jobId, access, transport);
    t2.after(() => controller.dispose());
    const actions = createDrawsDeviceActions({
      jobId, ...access, peek: () => peekDrawsDraft(jobId, profile.backing), durable: () => true,
      controller: () => controller, transport, lock,
    });
    const unregister = actions.register({ kind: 'new_draw_draft', label: 'New draft', run: () => {} });
    adapters.set(actions.adapter.subject, actions.adapter);
    locks.open.add(actions.adapter.subject);
    return {
      ...access, controller, loaded,
      unmount() {
        unregister();
        controller.dispose();
        if (adapters.get(actions.adapter.subject) === actions.adapter) adapters.delete(actions.adapter.subject);
        locks.open.delete(actions.adapter.subject);
      },
    };
  };

  const list = async (call: Call, jobId: string) => {
    const listed = ok<{ status: string; subjects: Array<{ subject: string; availability: string; actions: Array<{ action: string }> }> }>(await call('device_edits.list'));
    return { status: listed.status, entry: listed.subjects.find((item) => item.subject.endsWith(`/draws/${jobId}`)) };
  };
  const read = async (call: Call, jobId: string) => {
    const { entry } = await list(call, jobId);
    assert.ok(entry, `draws/${jobId} is listed`);
    return ok<Mirror>(await call('device_edits.read', { subject: entry.subject }));
  };
  const request = (mirror: Mirror, action: string, requestId: string) => {
    const offer = mirror.actions.find((item) => item.action === action);
    assert.ok(offer, `${action} in ${JSON.stringify(mirror.actions)}`);
    return { subject: mirror.subject, version: mirror.version, action, token: offer.token, requestId };
  };
  const result = async (call: Call, receiptId: string) => ok<{
    status: string; revision?: number; cause?: { code: string }; appliedOnDevice?: boolean;
    saves?: Array<{ requestId: string; revision: number }>; settled?: { requestId: string; revision: number };
  }>(await call('device_edits.result', { receiptId }));
  const stored = (jobId: string) => {
    const record = peekDrawsDraft(jobId, profile.backing);
    assert.ok(record && record !== 'unknown');
    return record;
  };
  return {
    cli, mcp, store, profile, storage, appTransport, locks, seed, write, queue, syncOnce, tab, mountScreen,
    list, read, request, result, stored, saved: (jobId: string) => appTransport.read(jobId),
    history: async (jobId: string) => ok<{ data: Array<{ requestId: string; revision: number }> }>(await cli('draws.history', { jobId })).data,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function settle(page: { tick: () => Promise<void>; settled: () => Promise<void> | null }) {
  await page.tick();
  await page.settled();
}

/**
 * Leave a stored Draws conflict as the screen leaves it: the person queued a new draft and a note offline, the save
 * met a draft saved elsewhere meanwhile, and then they moved to another screen. Nothing of it is mounted afterwards.
 */
async function storedConflict(fx: Fixture, jobId: string) {
  await fx.seed(jobId);
  fx.queue(jobId, [
    { type: 'create_draft', drawId: 'device-draft' },
    { type: 'set_line_note', drawId: 'device-draft', lineId, note: 'Synthetic device note' },
  ]);
  await fx.write(fx.cli, jobId, 'draws.create_draft', { drawId: 'saved-elsewhere' });
  const record = await fx.syncOnce(jobId);
  assert.equal(record.saveState, 'conflict');
  assert.ok(record.conflict);
  return record;
}

test('the shell lists every stored Draws draft, and skips set-aside copies, the probe and other workflows', () => {
  assert.deepEqual(storedDrawsJobs([
    'diligent.draws.draft.v1:SYN-B', 'diligent.draws.draft.v1:SYN-A', 'diligent.draws.draft.v1:probe',
    'diligent.draws.draft.v1:SYN-A.unreadable.2027-01-01T00:00:00.000Z', 'diligent.schedule.draft.v1:SYN-C', 'unrelated',
  ]), ['SYN-A', 'SYN-B']);
});

test('a stored Draws conflict on another screen is listed fresh and settled once via CLI Send my edits and MCP Use saved', async (t) => {
  const fx = await fixture(t);
  const unrelated = 'SYN-DRAWS-UNRELATED';
  await fx.seed(unrelated);
  fx.queue(unrelated, [{ type: 'create_draft', drawId: 'leave-alone' }]);
  for (const send of [true, false]) {
    const jobId = send ? 'SYN-DRAWS-SEND' : 'SYN-DRAWS-SAVED';
    const conflict = await storedConflict(fx, jobId);

    // The page as it was: with no Draws screen mounted, nothing offers the stored draft.
    const before = fx.tab();
    await before.page.tick();
    assert.equal((await fx.list(fx.cli, jobId)).entry, undefined);
    await before.page.close();

    const shell = fx.tab({});
    await shell.page.tick();
    const mirror = await fx.read(send ? fx.mcp : fx.cli, jobId);
    assert.equal(mirror.availability, 'fresh');
    assert.equal(mirror.value.saveState, 'conflict');
    assert.deepEqual(mirror.value.comparison?.differences, [
      'Draft device-draft: only on this device', 'Draft saved-elsewhere: only in the saved copy',
    ]);
    // Only the queue choices: New draft and the percent fields stay with the open Draws screen.
    assert.deepEqual(mirror.actions.map(({ action }) => action), ['send_my_edits', 'use_saved_copy']);

    const act = send ? fx.cli : fx.mcp;
    const other = send ? fx.mcp : fx.cli;
    const input = fx.request(mirror, send ? 'send_my_edits' : 'use_saved_copy', `${jobId}-choose`);
    refusal(await other('device_edits.act', { ...input, version: 'stale' }), 'device_state_changed');
    refusal(await other('device_edits.act', { ...input, action: 'new_draw_draft' }), 'action_unavailable');
    const accepted = ok(await act('device_edits.act', input));
    assert.deepEqual(ok(await other('device_edits.act', input)), accepted);
    await settle(shell.page);
    const saved = await fx.saved(jobId);
    assert.deepEqual(await fx.result(other, input.requestId), send
      ? {
        requestId: input.requestId, requestedBy, status: 'saved', revision: saved.revision,
        saves: await savesAfter(fx, jobId, conflict.conflict!.serverRevision),
      }
      : { requestId: input.requestId, requestedBy, status: 'applied_on_device' });
    assert.equal(saved.revision, send ? conflict.conflict!.serverRevision + 2 : conflict.conflict!.serverRevision);
    assert.equal(hasDraw(saved.book, 'saved-elsewhere'), true);
    assert.equal(hasDraw(saved.book, 'device-draft'), send);
    assert.equal(note(saved.book, 'device-draft'), send ? 'Synthetic device note' : undefined);
    if (send) {
      // The queue went out with fresh request IDs on the compared saved book, never the conflicted ones.
      const sent = (await fx.history(jobId)).slice(-2).map(({ requestId }) => requestId);
      assert.equal(sent.some((requestId) => conflict.queue.some((edit) => edit.requestId === requestId)), false);
    }
    const settled = fx.stored(jobId);
    assert.equal(settled.saveState, 'synced');
    assert.equal(settled.base.revision, saved.revision);
    // Settled: still listed, now with nothing to choose, and the same request replays its receipt without a write.
    await shell.page.tick();
    assert.deepEqual((await fx.read(other, jobId)).actions, []);
    assert.deepEqual(ok(await act('device_edits.act', input)), accepted);
    await settle(shell.page);
    assert.equal((await fx.saved(jobId)).revision, saved.revision);
    await shell.page.close();
  }
  assert.deepEqual(fx.stored(unrelated).queue.map(({ command }) => command.type), ['create_draft'], 'another job is untouched');
});

test('a refused head is dropped from another screen and the edits behind it are sent before the choice answers', async (t) => {
  const fx = await fixture(t);
  const jobId = 'SYN-DRAWS-REFUSED';
  await fx.seed(jobId);
  await fx.write(fx.cli, jobId, 'draws.create_draft', { drawId: 'other-draft' });
  assert.ok(fx.storage.save(localFromServer(jobId, await fx.saved(jobId))));
  fx.queue(jobId, [
    { type: 'create_draft', drawId: 'same-draft' },
    { type: 'set_line_note', drawId: 'same-draft', lineId, note: 'Do not apply to the duplicate' },
    { type: 'set_line_note', drawId: 'other-draft', lineId: otherLineId, note: 'Keep this independent edit' },
  ]);
  await fx.write(fx.mcp, jobId, 'draws.create_draft', { drawId: 'same-draft' });
  assert.equal((await fx.syncOnce(jobId)).saveState, 'conflict');
  const shell = fx.tab({});
  await shell.page.tick();
  const send = fx.request(await fx.read(fx.mcp, jobId), 'send_my_edits', `${jobId}-send`);
  ok(await fx.mcp('device_edits.act', send));
  await settle(shell.page);
  const refused = await fx.result(fx.cli, send.requestId);
  assert.equal(refused.status, 'refused');
  assert.equal(refused.cause?.code, 'draw_exists');
  await shell.page.tick();
  const head = await fx.read(fx.cli, jobId);
  assert.equal(head.value.refusal?.code, 'draw_exists');
  assert.equal(head.value.refusal?.laterEdits, 2);
  assert.deepEqual(head.actions.map(({ action }) => action), ['drop_edit', 'use_saved_copy']);
  const savedBefore = await fx.saved(jobId);

  const drop = fx.request(head, 'drop_edit', `${jobId}-drop`);
  ok(await fx.cli('device_edits.act', drop));
  await settle(shell.page);
  const saved = await fx.saved(jobId);
  const dropSaves = await savesAfter(fx, jobId, savedBefore.revision);
  assert.deepEqual(await fx.result(fx.mcp, drop.requestId), {
    requestId: drop.requestId, requestedBy, status: 'saved', revision: saved.revision, saves: dropSaves,
  });
  assert.ok(dropSaves.every(({ requestId }) => head.value.queue.slice(1).some((edit) => edit.requestId === requestId)), 'only edits behind the dropped one');
  assert.equal(saved.revision, savedBefore.revision + 1, 'the independent edit was saved once');
  assert.equal(note(saved.book, 'other-draft', otherLineId), 'Keep this independent edit');
  assert.equal(note(saved.book, 'same-draft'), undefined, 'the dependent edit went with the dropped create');
  const settled = fx.stored(jobId);
  assert.deepEqual([settled.saveState, settled.queue.length, settled.base.revision], ['synced', 0, saved.revision], 'nothing waits to be sent');
  await shell.page.close();
});

test('one owner per draft across tabs: an open Draws screen owns it, and the shell takes it back when it closes', async (t) => {
  const fx = await fixture(t);
  const jobId = 'SYN-DRAWS-TABS';
  await storedConflict(fx, jobId);
  const shell = fx.tab({});
  const screenTab = fx.tab();
  await shell.page.tick();
  const background = await fx.read(fx.mcp, jobId);
  assert.deepEqual(background.actions.map(({ action }) => action), ['send_my_edits', 'use_saved_copy']);

  // The person opens Draws for the job in another tab. Only that tab offers it now, with its New draft too.
  const screen = fx.mountScreen(t, screenTab.adapters, jobId);
  await screenTab.page.tick();
  await shell.page.tick();
  const onScreen = await fx.read(fx.cli, jobId);
  assert.equal(onScreen.availability, 'fresh');
  assert.deepEqual(onScreen.actions.map(({ action }) => action), ['send_my_edits', 'use_saved_copy', 'new_draw_draft']);
  assert.notEqual(onScreen.actions[0]?.token.split('.')[0], background.actions[0]?.token.split('.')[0]);
  refusal(await fx.cli('device_edits.act', fx.request(background, 'use_saved_copy', 'shell-token-while-screen-open')), 'device_not_live');
  assert.equal(fx.stored(jobId).saveState, 'conflict');

  // The person leaves Draws: the shell offers the draft again, and its choice is the one that lands.
  screen.unmount();
  await screenTab.page.close();
  await shell.page.tick();
  const back = await fx.read(fx.mcp, jobId);
  assert.deepEqual(back.actions.map(({ action }) => action), ['send_my_edits', 'use_saved_copy']);
  const input = fx.request(back, 'use_saved_copy', 'shell-after-handoff');
  ok(await fx.mcp('device_edits.act', input));
  await settle(shell.page);
  assert.equal((await fx.result(fx.cli, input.requestId)).status, 'applied_on_device');
  assert.equal(fx.stored(jobId).saveState, 'synced');
  await shell.page.close();
});

test('a Draws screen left mid-save hands its send to the shell, which settles it once with the same request ID', async (t) => {
  const fx = await fixture(t);
  const jobId = 'SYN-DRAWS-LEFT';
  await fx.seed(jobId);
  // The screen's send is held before it reaches the API, as when the person navigates away while it is in flight.
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reached = () => {};
  const inFlight = new Promise<void>((resolve) => { reached = resolve; });
  const screenAnswers: Array<{ ok: boolean; revision?: number | null; requestId?: string }> = [];
  const held: DrawsTransport = {
    ...fx.appTransport,
    send: async (request) => {
      reached();
      await gate;
      const answer = await fx.appTransport.send(request);
      screenAnswers.push(answer.ok ? { ok: true, revision: answer.revision, requestId: answer.requestId } : { ok: false });
      return answer;
    },
  };
  const screenTab = fx.tab();
  const screen = fx.mountScreen(t, screenTab.adapters, jobId, held);
  const queued = enqueue(screen.get(), { type: 'create_draft', drawId: 'left-draft' }, () => `${jobId}-page-edit`);
  assert.ok(queued.ok);
  screen.set(queued.record);
  screen.controller.kick();
  await inFlight;
  const before = await fx.saved(jobId);
  assert.equal(fx.stored(jobId).saveState, 'sending');
  console.log(`READBACK screen-send-held ${JSON.stringify({ revision: before.revision, requestId: `${jobId}-page-edit` })}`);

  // The person moves to another screen: Draws unmounts, and the shell tab offers the draft as it was left.
  screen.unmount();
  await screenTab.page.close();
  const shell = fx.tab({});
  await shell.page.tick();
  const mirror = await fx.read(fx.cli, jobId);
  assert.equal(mirror.value.saveState, 'sending');
  assert.deepEqual(mirror.value.queue.map(({ requestId, command }) => [requestId, command.type]), [[`${jobId}-page-edit`, 'create_draft']]);
  assert.deepEqual(mirror.actions.map(({ action }) => action), ['check_now']);
  const check = fx.request(mirror, 'check_now', `${jobId}-check`);
  ok(await fx.mcp('device_edits.act', check));
  await settle(shell.page);
  const receipt = await fx.result(fx.cli, check.requestId);
  const saved = await fx.saved(jobId);
  console.log(`READBACK shell-check ${JSON.stringify({ receipt, revision: saved.revision })}`);
  const left = { requestId: `${jobId}-page-edit`, revision: before.revision + 1 };
  // The send the screen left unanswered is the one Check now settled.
  assert.deepEqual(receipt, { requestId: check.requestId, requestedBy, status: 'saved', revision: before.revision + 1, saves: [left], settled: left });
  assert.equal(hasDraw(saved.book, 'left-draft'), true, 'the person\'s input was saved');

  // The held request from the closed screen arrives last: the API replays it, and nothing is written twice.
  release();
  await new Promise((resolve) => setImmediate(resolve));
  for (let wait = 0; wait < 20 && screenAnswers.length === 0; wait += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  console.log(`READBACK late-original-request ${JSON.stringify(screenAnswers)}`);
  assert.deepEqual(screenAnswers, [{ ok: true, revision: before.revision + 1, requestId: `${jobId}-page-edit` }]);
  assert.equal((await fx.saved(jobId)).revision, before.revision + 1);
  const history = await fx.history(jobId);
  assert.equal(history.filter(({ requestId }) => requestId === `${jobId}-page-edit`).length, 1);
  const settled = fx.stored(jobId);
  assert.deepEqual([settled.saveState, settled.base.revision], ['synced', before.revision + 1]);
  await shell.page.close();
});

test('closed and unreadable profiles: last seen is read-only, a send left by a closed page is checked, not doubled', async (t) => {
  const fx = await fixture(t);
  const jobId = 'SYN-DRAWS-RESTART';
  await fx.seed(jobId);
  const local = fx.queue(jobId, [{ type: 'create_draft', drawId: 'interrupted-draft' }]);
  // The screen sent this, the API stored it, and the page closed before the answer: still `sending`.
  const interrupted = markSending(local, Date.now());
  const sent = interrupted.queue[0]!;
  const stored = await fx.appTransport.send({ jobId, requestId: sent.requestId, command: sent.command, baseRevision: sent.sentBaseRevision! });
  assert.equal(stored.ok, true);
  assert.ok(fx.storage.save(interrupted));
  fx.profile.backing.setItem('diligent.draws.draft.v1:SYN-DRAWS-DAMAGED', '{"version":1,"record":{"jobId":"other"}}');

  const shell = fx.tab({});
  await shell.page.tick();
  const damaged = await fx.read(fx.cli, 'SYN-DRAWS-DAMAGED');
  assert.deepEqual([damaged.value.saveState, damaged.actions], ['unreadable', []]);
  const mirror = await fx.read(fx.cli, jobId);
  const input = fx.request(mirror, 'check_now', `${jobId}-check`);

  // Closed: the last copy stays listed with no actions, and a choice is refused and changes nothing.
  await shell.page.close();
  t.mock.timers.tick(5_000);
  const closed = await fx.read(fx.mcp, jobId);
  assert.deepEqual([closed.availability, closed.actions], ['last_seen', []]);
  refusal(await fx.cli('device_edits.act', input), 'device_not_live');
  assert.equal(fx.stored(jobId).saveState, 'sending');

  // Restarted: a new page's shell offers Check now, which settles the send from history without sending it again.
  const restarted = fx.tab({});
  await restarted.page.tick();
  const fresh = await fx.read(fx.mcp, jobId);
  // The closed session's token stays dead.
  refusal(await fx.mcp('device_edits.act', { ...fx.request(fresh, 'check_now', 'closed-token'), token: input.token }), 'device_not_live');
  const check = fx.request(fresh, 'check_now', `${jobId}-restart-check`);
  ok(await fx.mcp('device_edits.act', check));
  await settle(restarted.page);
  const saved = await fx.saved(jobId);
  const settled = { requestId: sent.requestId, revision: saved.revision };
  assert.deepEqual(await fx.result(fx.cli, check.requestId), {
    requestId: check.requestId, requestedBy, status: 'saved', revision: saved.revision, saves: [settled], settled,
  });
  assert.equal((await fx.history(jobId)).filter(({ requestId }) => requestId === sent.requestId).length, 1);
  assert.deepEqual([fx.stored(jobId).saveState, fx.stored(jobId).base.revision], ['synced', saved.revision]);
  assert.ok(fx.profile.values.has('diligent.draws.draft.v1:SYN-DRAWS-DAMAGED'), 'the unreadable draft is left in place');
  await restarted.page.close();
});

// Review 6194067624: a background choice settles the whole sendable queue before it answers, not just the sync
// controller's default six steps. Each queue alternates two cells, so no edit coalesces into another.
const longQueue = (drawId: string, count: number, tag: string): OfflineDrawCommand[] => Array.from({ length: count }, (_, index) => ({
  type: 'set_line_note', drawId, lineId: index % 2 === 0 ? lineId : otherLineId, note: `${tag} note ${index + 1}`,
}));

/** The saves a receipt names for these request IDs: as the history wrote them, in revision order. */
async function savesOf(fx: Fixture, jobId: string, requestIds: string[]) {
  return (await fx.history(jobId)).filter(({ requestId }) => requestIds.includes(requestId))
    .map(({ requestId, revision }) => ({ requestId, revision })).sort((a, b) => a.revision - b.revision);
}

/** The saves written after `revision`. */
async function savesAfter(fx: Fixture, jobId: string, revision: number) {
  return (await fx.history(jobId)).filter((entry) => entry.revision > revision)
    .map(({ requestId, revision: written }) => ({ requestId, revision: written }));
}

/** The saved history entries for these request IDs, counted per ID. */
async function sentOnce(fx: Fixture, jobId: string, requestIds: string[]) {
  const history = await fx.history(jobId);
  return requestIds.map((requestId) => history.filter((entry) => entry.requestId === requestId).length);
}

test('Drop this edit from another screen sends every one of eight edits behind the refused head before it answers', async (t) => {
  const fx = await fixture(t);
  const jobId = 'SYN-DRAWS-LONG-DROP';
  await fx.seed(jobId);
  await fx.write(fx.cli, jobId, 'draws.create_draft', { drawId: 'other-draft' });
  assert.ok(fx.storage.save(localFromServer(jobId, await fx.saved(jobId))));
  const queued = fx.queue(jobId, [{ type: 'create_draft', drawId: 'same-draft' }, ...longQueue('other-draft', 8, 'Drop')]);
  const behind = queued.queue.slice(1).map(({ requestId }) => requestId);
  await fx.write(fx.mcp, jobId, 'draws.create_draft', { drawId: 'same-draft' });
  assert.equal((await fx.syncOnce(jobId)).saveState, 'conflict');
  const shell = fx.tab({});
  await shell.page.tick();
  const send = fx.request(await fx.read(fx.mcp, jobId), 'send_my_edits', `${jobId}-send`);
  ok(await fx.mcp('device_edits.act', send));
  await settle(shell.page);
  assert.equal((await fx.result(fx.cli, send.requestId)).cause?.code, 'draw_exists');
  await shell.page.tick();
  const head = await fx.read(fx.cli, jobId);
  assert.equal(head.value.refusal?.laterEdits, 8);
  const rebased = head.value.queue.slice(1).map(({ requestId }) => requestId);
  assert.equal(rebased.length, 8);
  const savedBefore = await fx.saved(jobId);

  const drop = fx.request(head, 'drop_edit', `${jobId}-drop`);
  ok(await fx.cli('device_edits.act', drop));
  await settle(shell.page);
  const receipt = await fx.result(fx.mcp, drop.requestId);
  const stored = fx.stored(jobId);
  const saved = await fx.saved(jobId);
  console.log(`READBACK long-drop ${JSON.stringify({ receipt, saveState: stored.saveState, left: stored.queue.length, revisionBefore: savedBefore.revision, revision: saved.revision, sentOnce: await sentOnce(fx, jobId, rebased) })}`);
  const dropSaves = await savesAfter(fx, jobId, savedBefore.revision);
  assert.deepEqual(receipt, { requestId: drop.requestId, requestedBy, status: 'saved', revision: saved.revision, saves: dropSaves });
  assert.deepEqual(dropSaves.map(({ requestId }) => requestId), rebased, 'the eight edits behind the dropped one, in order');
  assert.deepEqual([stored.saveState, stored.queue.length, stored.base.revision], ['synced', 0, saved.revision], 'nothing waits to be sent');
  assert.equal(saved.revision, savedBefore.revision + 8);
  assert.deepEqual(await sentOnce(fx, jobId, rebased), rebased.map(() => 1), 'each edit was saved once');
  assert.equal(note(saved.book, 'other-draft'), 'Drop note 7');
  assert.equal(note(saved.book, 'other-draft', otherLineId), 'Drop note 8');
  assert.ok(behind.every((requestId) => !rebased.includes(requestId)), 'the rebased queue carries fresh request IDs');
  // The same request replays its receipt and writes nothing.
  ok(await fx.mcp('device_edits.act', drop));
  await settle(shell.page);
  assert.equal((await fx.saved(jobId)).revision, saved.revision);
  await shell.page.close();
});

test('Send my edits from another screen saves all eight conflicted edits once and answers saved', async (t) => {
  const fx = await fixture(t);
  const jobId = 'SYN-DRAWS-LONG-SEND';
  await fx.seed(jobId);
  await fx.write(fx.cli, jobId, 'draws.create_draft', { drawId: 'base-draft' });
  assert.ok(fx.storage.save(localFromServer(jobId, await fx.saved(jobId))));
  fx.queue(jobId, longQueue('base-draft', 8, 'Send'));
  await fx.write(fx.cli, jobId, 'draws.create_draft', { drawId: 'saved-elsewhere' });
  assert.equal((await fx.syncOnce(jobId)).saveState, 'conflict');
  const shell = fx.tab({});
  await shell.page.tick();
  const mirror = await fx.read(fx.cli, jobId);
  assert.equal(mirror.value.queue.length, 8);
  const competing = mirror.value.comparison!.revision;
  const send = fx.request(mirror, 'send_my_edits', `${jobId}-send`);
  const accepted = ok(await fx.cli('device_edits.act', send));
  await settle(shell.page);
  const receipt = await fx.result(fx.mcp, send.requestId);
  const stored = fx.stored(jobId);
  const saved = await fx.saved(jobId);
  const sent = (await fx.history(jobId)).filter(({ revision }) => revision > competing).map(({ requestId }) => requestId);
  console.log(`READBACK long-send ${JSON.stringify({ receipt, saveState: stored.saveState, left: stored.queue.length, competing, revision: saved.revision, sent: sent.length })}`);
  assert.deepEqual(receipt, {
    requestId: send.requestId, requestedBy, status: 'saved', revision: competing + 8, saves: await savesAfter(fx, jobId, competing),
  });
  assert.deepEqual([stored.saveState, stored.queue.length, stored.base.revision], ['synced', 0, competing + 8]);
  assert.equal(new Set(sent).size, 8, 'eight distinct requests, each saved once');
  assert.ok(sent.every((requestId) => !mirror.value.queue.some((edit) => edit.requestId === requestId)), 'fresh request IDs on the compared book');
  assert.equal(note(saved.book, 'base-draft'), 'Send note 7');
  assert.equal(hasDraw(saved.book, 'saved-elsewhere'), true);
  assert.deepEqual(ok(await fx.mcp('device_edits.act', send)), accepted);
  await settle(shell.page);
  assert.equal((await fx.saved(jobId)).revision, saved.revision);
  await shell.page.close();
});

test('Check now from another screen sends a queue of eight unsent edits with their own request IDs and answers saved', async (t) => {
  const fx = await fixture(t);
  const jobId = 'SYN-DRAWS-LONG-CHECK';
  await fx.seed(jobId);
  await fx.write(fx.cli, jobId, 'draws.create_draft', { drawId: 'base-draft' });
  assert.ok(fx.storage.save(localFromServer(jobId, await fx.saved(jobId))));
  const queued = fx.queue(jobId, longQueue('base-draft', 8, 'Check'));
  const requestIds = queued.queue.map(({ requestId }) => requestId);
  const savedBefore = await fx.saved(jobId);
  const shell = fx.tab({});
  await shell.page.tick();
  const check = fx.request(await fx.read(fx.mcp, jobId), 'check_now', `${jobId}-check`);
  ok(await fx.mcp('device_edits.act', check));
  await settle(shell.page);
  const receipt = await fx.result(fx.cli, check.requestId);
  const stored = fx.stored(jobId);
  console.log(`READBACK long-check ${JSON.stringify({ receipt, saveState: stored.saveState, left: stored.queue.length, sentOnce: await sentOnce(fx, jobId, requestIds) })}`);
  // Nothing had been sent before Check now, so no unanswered request is named as settled.
  assert.deepEqual(receipt, {
    requestId: check.requestId, requestedBy, status: 'saved', revision: savedBefore.revision + 8,
    saves: requestIds.map((requestId, index) => ({ requestId, revision: savedBefore.revision + index + 1 })),
  });
  assert.deepEqual([stored.saveState, stored.queue.length], ['synced', 0]);
  assert.deepEqual(await sentOnce(fx, jobId, requestIds), requestIds.map(() => 1));
  await shell.page.close();
});

test('a real refusal in the middle of a long Send my edits stops there, answers the refusal and keeps the rest to drop or send', async (t) => {
  const fx = await fixture(t);
  const jobId = 'SYN-DRAWS-LONG-REFUSED';
  await fx.seed(jobId);
  await fx.write(fx.cli, jobId, 'draws.create_draft', { drawId: 'base-draft' });
  assert.ok(fx.storage.save(localFromServer(jobId, await fx.saved(jobId))));
  const notes = longQueue('base-draft', 7, 'Refused');
  fx.queue(jobId, [...notes.slice(0, 3), { type: 'create_draft', drawId: 'taken' }, ...notes.slice(3)]);
  await fx.write(fx.cli, jobId, 'draws.create_draft', { drawId: 'taken' });
  assert.equal((await fx.syncOnce(jobId)).saveState, 'conflict');
  const shell = fx.tab({});
  await shell.page.tick();
  const mirror = await fx.read(fx.cli, jobId);
  const competing = mirror.value.comparison!.revision;
  const send = fx.request(mirror, 'send_my_edits', `${jobId}-send`);
  ok(await fx.mcp('device_edits.act', send));
  await settle(shell.page);
  const receipt = await fx.result(fx.cli, send.requestId);
  const stopped = fx.stored(jobId);
  console.log(`READBACK long-refused ${JSON.stringify({ receipt, saveState: stopped.saveState, left: stopped.queue.length, revision: (await fx.saved(jobId)).revision })}`);
  assert.equal(receipt.cause?.code, 'draw_exists');
  assert.deepEqual(receipt.saves, await savesAfter(fx, jobId, competing), 'the refusal names the three writes saved before it');
  assert.equal(receipt.saves?.length, 3);
  assert.equal((await fx.saved(jobId)).revision, competing + 3, 'the three edits before the refusal were saved, nothing after it');
  assert.deepEqual([stopped.saveState, stopped.queue.length, stopped.queue[0]!.command.type], ['refused', 5, 'create_draft']);

  // The rest is still offered: Drop this edit sends the four behind it, each once.
  await shell.page.tick();
  const head = await fx.read(fx.mcp, jobId);
  assert.equal(head.value.refusal?.laterEdits, 4);
  const behind = head.value.queue.slice(1).map(({ requestId }) => requestId);
  const drop = fx.request(head, 'drop_edit', `${jobId}-drop`);
  ok(await fx.cli('device_edits.act', drop));
  await settle(shell.page);
  const saved = await fx.saved(jobId);
  assert.deepEqual(await fx.result(fx.mcp, drop.requestId), {
    requestId: drop.requestId, requestedBy, status: 'saved', revision: competing + 7, saves: await savesOf(fx, jobId, behind),
  });
  assert.deepEqual((await savesOf(fx, jobId, behind)).map(({ revision }) => revision), [4, 5, 6, 7].map((n) => competing + n));
  assert.equal(saved.revision, competing + 7);
  assert.deepEqual(await sentOnce(fx, jobId, behind), [1, 1, 1, 1]);
  assert.deepEqual([fx.stored(jobId).saveState, fx.stored(jobId).queue.length], ['synced', 0]);
  assert.equal(note(saved.book, 'base-draft', otherLineId), 'Refused note 6');
  assert.equal(note(saved.book, 'base-draft'), 'Refused note 7');
  await shell.page.close();
});

test('a failed request in the middle of a long Check now stops the drain with no retry, and the next Check now settles the rest once', async (t) => {
  const fx = await fixture(t);
  const jobId = 'SYN-DRAWS-LONG-FAILED';
  await fx.seed(jobId);
  await fx.write(fx.cli, jobId, 'draws.create_draft', { drawId: 'base-draft' });
  assert.ok(fx.storage.save(localFromServer(jobId, await fx.saved(jobId))));
  const queued = fx.queue(jobId, longQueue('base-draft', 8, 'Failed'));
  const requestIds = queued.queue.map(({ requestId }) => requestId);
  const before = await fx.saved(jobId);
  // The fourth request is lost on the way: the API never sees it.
  let sends = 0;
  let failOn = 4;
  const flaky: DrawsTransport = {
    ...fx.appTransport,
    send: async (request) => {
      sends += 1;
      if (sends === failOn) throw new TypeError('Failed to fetch');
      return fx.appTransport.send(request);
    },
  };
  const shell = fx.tab({ transport: flaky });
  await shell.page.tick();
  const check = fx.request(await fx.read(fx.mcp, jobId), 'check_now', `${jobId}-check`);
  ok(await fx.mcp('device_edits.act', check));
  await settle(shell.page);
  const receipt = await fx.result(fx.cli, check.requestId);
  const stopped = fx.stored(jobId);
  console.log(`READBACK long-failed ${JSON.stringify({ receipt, saveState: stopped.saveState, left: stopped.queue.length, sends, revision: (await fx.saved(jobId)).revision })}`);
  // The three that committed are named; the lost fourth leaves the choice's outcome unknown.
  assert.deepEqual(receipt, {
    requestId: check.requestId, requestedBy, status: 'outcome_unknown', appliedOnDevice: true,
    saves: await savesOf(fx, jobId, requestIds.slice(0, 3)),
  });
  assert.equal(receipt.saves?.length, 3);
  assert.equal((await fx.saved(jobId)).revision, before.revision + 3);
  assert.deepEqual([stopped.saveState, stopped.queue.length, stopped.queue[0]!.requestId], ['uncertain', 5, requestIds[3]]);
  // No surprise retry: the controller's retry timer ended with the choice.
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.equal(sends, 4);
  assert.equal((await fx.saved(jobId)).revision, before.revision + 3);

  // The next Check now sends the unanswered request with its own ID, then the rest, each once.
  failOn = 0;
  await shell.page.tick();
  const again = fx.request(await fx.read(fx.cli, jobId), 'check_now', `${jobId}-check-again`);
  ok(await fx.cli('device_edits.act', again));
  await settle(shell.page);
  // The lost request committed on its replay: it is named as settled, apart from the final revision.
  assert.deepEqual(await fx.result(fx.mcp, again.requestId), {
    requestId: again.requestId, requestedBy, status: 'saved', revision: before.revision + 8,
    saves: await savesOf(fx, jobId, requestIds.slice(3)), settled: { requestId: requestIds[3], revision: before.revision + 4 },
  });
  assert.deepEqual(await sentOnce(fx, jobId, requestIds), requestIds.map(() => 1));
  assert.deepEqual([fx.stored(jobId).saveState, fx.stored(jobId).queue.length], ['synced', 0]);
  await shell.page.close();
});

test('a long drain that outlives its command stops writing, keeps the unanswered send, and the next Check now settles it once', async (t) => {
  const fx = await fixture(t);
  const jobId = 'SYN-DRAWS-LONG-EXPIRED';
  await fx.seed(jobId);
  await fx.write(fx.cli, jobId, 'draws.create_draft', { drawId: 'base-draft' });
  assert.ok(fx.storage.save(localFromServer(jobId, await fx.saved(jobId))));
  const queued = fx.queue(jobId, longQueue('base-draft', 8, 'Expired'));
  const requestIds = queued.queue.map(({ requestId }) => requestId);
  const before = await fx.saved(jobId);
  // The fourth answer arrives after the command's deadline has passed.
  let sends = 0;
  let slowOn = 4;
  const slow: DrawsTransport = {
    ...fx.appTransport,
    send: async (request) => {
      sends += 1;
      const answer = await fx.appTransport.send(request);
      if (sends === slowOn) t.mock.timers.tick(15_000);
      return answer;
    },
  };
  const shell = fx.tab({ transport: slow });
  await shell.page.tick();
  const check = fx.request(await fx.read(fx.mcp, jobId), 'check_now', `${jobId}-check`);
  ok(await fx.mcp('device_edits.act', check));
  await settle(shell.page);
  const receipt = await fx.result(fx.cli, check.requestId);
  const stopped = fx.stored(jobId);
  console.log(`READBACK long-expired ${JSON.stringify({ receipt, saveState: stopped.saveState, left: stopped.queue.length, sends, revision: (await fx.saved(jobId)).revision })}`);
  // The drain lost its ownership at the deadline, so the choice is unknown. It still names every write it sent that
  // the server committed: the three it saw answered and the fourth whose answer came too late. The device still
  // holds the fourth, so nothing here reads as saved.
  assert.deepEqual(receipt, {
    requestId: check.requestId, requestedBy, status: 'outcome_unknown', appliedOnDevice: true,
    saves: await savesOf(fx, jobId, requestIds.slice(0, 4)),
  });
  assert.deepEqual(receipt.saves?.map(({ revision }) => revision), [1, 2, 3, 4].map((step) => before.revision + step));
  assert.equal(sends, 4, 'nothing is sent once the command has expired');
  assert.equal((await fx.saved(jobId)).revision, before.revision + 4, 'the fourth request was saved by the API');
  assert.deepEqual([stopped.saveState, stopped.queue.length, stopped.queue[0]!.requestId], ['sending', 5, requestIds[3]]);

  // The stored send is offered as Check now; it settles the fourth from its answer and sends the rest, each once.
  slowOn = 0;
  await shell.page.tick();
  const again = fx.request(await fx.read(fx.cli, jobId), 'check_now', `${jobId}-check-again`);
  ok(await fx.cli('device_edits.act', again));
  await settle(shell.page);
  // The originating unanswered request and its revision, separate from the final revision the later saves reached.
  assert.deepEqual(await fx.result(fx.mcp, again.requestId), {
    requestId: again.requestId, requestedBy, status: 'saved', revision: before.revision + 8,
    saves: await savesOf(fx, jobId, requestIds.slice(3)), settled: { requestId: requestIds[3], revision: before.revision + 4 },
  });
  assert.deepEqual(await sentOnce(fx, jobId, requestIds), requestIds.map(() => 1));
  assert.deepEqual([fx.stored(jobId).saveState, fx.stored(jobId).queue.length], ['synced', 0]);
  await shell.page.close();
});

test('a history lookup that never answers after the deadline does not keep the screen out, and cannot change the draft later', async (t) => {
  const fx = await fixture(t);
  const jobId = 'SYN-DRAWS-LONG-NO-HISTORY';
  await fx.seed(jobId);
  await fx.write(fx.cli, jobId, 'draws.create_draft', { drawId: 'base-draft' });
  assert.ok(fx.storage.save(localFromServer(jobId, await fx.saved(jobId))));
  const queued = fx.queue(jobId, longQueue('base-draft', 8, 'Withheld'));
  const requestIds = queued.queue.map(({ requestId }) => requestId);
  const before = await fx.saved(jobId);
  // As in the deadline case, the fourth answer arrives after the command's deadline. Every history read after that is
  // withheld until the test releases it, as when the API stops answering that read.
  let sends = 0;
  let slowOn = 4;
  let withhold = false;
  let historyReads = 0;
  let heldDuringLookup: boolean | null = null;
  const withheld: Array<() => void> = [];
  const slow: DrawsTransport = {
    ...fx.appTransport,
    send: async (request) => {
      sends += 1;
      const answer = await fx.appTransport.send(request);
      if (sends === slowOn) {
        t.mock.timers.tick(15_000);
        withhold = true;
      }
      return answer;
    },
    history: async (id) => {
      historyReads += 1;
      if (!withhold) return fx.appTransport.history(id);
      heldDuringLookup = fx.locks.running.has(`draws/${id}`);
      await new Promise<void>((resolve) => { withheld.push(resolve); });
      return fx.appTransport.history(id);
    },
  };
  const shell = fx.tab({ transport: slow });
  await shell.page.tick();
  const subject = `draws/${jobId}`;
  assert.ok((await fx.read(fx.mcp, jobId)).subject.endsWith(`/${subject}`));
  const check = fx.request(await fx.read(fx.mcp, jobId), 'check_now', `${jobId}-check`);
  ok(await fx.mcp('device_edits.act', check));
  // The choice answers and lets go of the draft within the lookup's bound, while the history read is still withheld.
  const started = performance.now();
  const answered = await Promise.race([
    settle(shell.page).then(() => true),
    new Promise<false>((resolve) => { setTimeout(() => resolve(false), 15_000); }),
  ]);
  const heldMs = performance.now() - started;
  assert.equal(answered, true, 'the background choice answered while its history read was withheld');
  assert.ok(heldMs < 10_000, `the draft was released after ${Math.round(heldMs)} ms`);
  assert.equal(withheld.length, 1, 'the history read was still outstanding');
  assert.equal(heldDuringLookup, true, 'the lookup ran while the background owner held the draft');
  assert.equal(fx.locks.running.has(subject), false, 'the background owner no longer holds the draft');

  // Nothing unconfirmed is claimed: with no history, no write is named. The pending fourth is left as it was.
  const receipt = await fx.result(fx.cli, check.requestId);
  assert.deepEqual(receipt, { requestId: check.requestId, requestedBy, status: 'outcome_unknown', appliedOnDevice: true });
  const stopped = fx.stored(jobId);
  assert.deepEqual([stopped.saveState, stopped.queue.length, stopped.queue[0]!.requestId], ['sending', 5, requestIds[3]]);
  assert.equal(sends, 4);

  // The person opens Draws: the screen takes the draft over and settles the fourth with its own request ID, then the rest.
  slowOn = 0;
  withhold = false;
  const screenTab = fx.tab();
  const screen = fx.mountScreen(t, screenTab.adapters, jobId);
  assert.equal(screen.get().queue[0]!.requestId, requestIds[3]);
  await screen.controller.checkNow({ takeOverSending: true });
  assert.deepEqual([screen.get().saveState, screen.get().queue.length, screen.get().base.revision], ['synced', 0, before.revision + 8]);
  assert.deepEqual(await sentOnce(fx, jobId, requestIds), requestIds.map(() => 1));

  // The withheld read finally answers. It changes neither the draft nor the receipt.
  const after = JSON.stringify(fx.stored(jobId));
  withheld.splice(0).forEach((release) => release());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(JSON.stringify(fx.stored(jobId)), after);
  assert.deepEqual(await fx.result(fx.mcp, check.requestId), receipt);
  assert.ok(historyReads >= 1);
  screen.unmount();
  await screenTab.page.close();
  await shell.page.close();
});

test('Drop this edit and Check now whose saved-book read fails keep every edit behind it and answer unknown, not applied', async (t) => {
  const fx = await fixture(t);
  const jobId = 'SYN-DRAWS-DROP-NO-READ';
  await fx.seed(jobId);
  await fx.write(fx.cli, jobId, 'draws.create_draft', { drawId: 'other-draft' });
  assert.ok(fx.storage.save(localFromServer(jobId, await fx.saved(jobId))));
  fx.queue(jobId, [{ type: 'create_draft', drawId: 'same-draft' }, ...longQueue('other-draft', 3, 'Unread')]);
  await fx.write(fx.mcp, jobId, 'draws.create_draft', { drawId: 'same-draft' });
  assert.equal((await fx.syncOnce(jobId)).saveState, 'conflict');
  let sends = 0;
  let readFails = false;
  const unread: DrawsTransport = {
    ...fx.appTransport,
    read: async (id) => {
      if (readFails) throw new TypeError('Failed to fetch');
      return fx.appTransport.read(id);
    },
    send: async (request) => {
      sends += 1;
      return fx.appTransport.send(request);
    },
  };
  const shell = fx.tab({ transport: unread });
  await shell.page.tick();
  const send = fx.request(await fx.read(fx.mcp, jobId), 'send_my_edits', `${jobId}-send`);
  ok(await fx.mcp('device_edits.act', send));
  await settle(shell.page);
  assert.equal((await fx.result(fx.cli, send.requestId)).cause?.code, 'draw_exists');
  await shell.page.tick();
  const head = await fx.read(fx.cli, jobId);
  const behind = head.value.queue.slice(1).map(({ requestId }) => requestId);
  const savedBefore = await fx.saved(jobId);
  const sentBefore = sends;

  // The read before the first send fails, so the drain never starts: nothing is sent and every edit stays queued.
  readFails = true;
  const drop = fx.request(head, 'drop_edit', `${jobId}-drop`);
  ok(await fx.cli('device_edits.act', drop));
  await settle(shell.page);
  assert.deepEqual(await fx.result(fx.mcp, drop.requestId), {
    requestId: drop.requestId, requestedBy, status: 'outcome_unknown', appliedOnDevice: true,
  });
  assert.equal(sends, sentBefore);
  assert.equal((await fx.saved(jobId)).revision, savedBefore.revision);
  assert.deepEqual(fx.stored(jobId).queue.map(({ requestId }) => requestId), behind);
  assert.ok(!fx.stored(jobId).queue.some((edit) => edit.command.type === 'create_draft'), 'the dropped edit stays dropped');

  // Check now meets the same failed read: still unknown, still nothing sent, the queue kept.
  await shell.page.tick();
  const check = fx.request(await fx.read(fx.mcp, jobId), 'check_now', `${jobId}-check`);
  ok(await fx.mcp('device_edits.act', check));
  await settle(shell.page);
  assert.deepEqual(await fx.result(fx.cli, check.requestId), {
    requestId: check.requestId, requestedBy, status: 'outcome_unknown', appliedOnDevice: true,
  });
  assert.equal(sends, sentBefore);
  assert.deepEqual(fx.stored(jobId).queue.map(({ requestId }) => requestId), behind);

  // Readable again: the next Check now sends each kept edit once and names them.
  readFails = false;
  await shell.page.tick();
  const again = fx.request(await fx.read(fx.cli, jobId), 'check_now', `${jobId}-check-again`);
  ok(await fx.cli('device_edits.act', again));
  await settle(shell.page);
  assert.deepEqual(await fx.result(fx.mcp, again.requestId), {
    requestId: again.requestId, requestedBy, status: 'saved', revision: savedBefore.revision + behind.length,
    saves: await savesOf(fx, jobId, behind),
  });
  assert.deepEqual(await sentOnce(fx, jobId, behind), behind.map(() => 1));
  await shell.page.close();
});

test('Drop this edit answers outcome unknown when a request behind it fails, and keeps the rest for Check now', async (t) => {
  const fx = await fixture(t);
  const jobId = 'SYN-DRAWS-LONG-DROP-FAILED';
  await fx.seed(jobId);
  await fx.write(fx.cli, jobId, 'draws.create_draft', { drawId: 'other-draft' });
  assert.ok(fx.storage.save(localFromServer(jobId, await fx.saved(jobId))));
  fx.queue(jobId, [{ type: 'create_draft', drawId: 'same-draft' }, ...longQueue('other-draft', 8, 'Cut')]);
  await fx.write(fx.mcp, jobId, 'draws.create_draft', { drawId: 'same-draft' });
  assert.equal((await fx.syncOnce(jobId)).saveState, 'conflict');
  let sends = 0;
  let failOn = 0;
  const flaky: DrawsTransport = {
    ...fx.appTransport,
    send: async (request) => {
      sends += 1;
      if (sends === failOn) throw new TypeError('Failed to fetch');
      return fx.appTransport.send(request);
    },
  };
  const shell = fx.tab({ transport: flaky });
  await shell.page.tick();
  const send = fx.request(await fx.read(fx.mcp, jobId), 'send_my_edits', `${jobId}-send`);
  ok(await fx.mcp('device_edits.act', send));
  await settle(shell.page);
  assert.equal((await fx.result(fx.cli, send.requestId)).cause?.code, 'draw_exists');
  await shell.page.tick();
  const head = await fx.read(fx.cli, jobId);
  const behind = head.value.queue.slice(1).map(({ requestId }) => requestId);
  const savedBefore = await fx.saved(jobId);

  // The third request behind the dropped edit is lost on the way.
  failOn = sends + 3;
  const drop = fx.request(head, 'drop_edit', `${jobId}-drop`);
  ok(await fx.cli('device_edits.act', drop));
  await settle(shell.page);
  const receipt = await fx.result(fx.mcp, drop.requestId);
  const stopped = fx.stored(jobId);
  console.log(`READBACK long-drop-failed ${JSON.stringify({ receipt, saveState: stopped.saveState, left: stopped.queue.length, revision: (await fx.saved(jobId)).revision })}`);
  assert.deepEqual(receipt, {
    requestId: drop.requestId, requestedBy, status: 'outcome_unknown', appliedOnDevice: true,
    saves: await savesOf(fx, jobId, behind.slice(0, 2)),
  });
  assert.equal(receipt.saves?.length, 2);
  assert.equal((await fx.saved(jobId)).revision, savedBefore.revision + 2);
  assert.deepEqual([stopped.saveState, stopped.queue.length, stopped.queue[0]!.requestId], ['uncertain', 6, behind[2]]);
  assert.ok(!stopped.queue.some((edit) => edit.command.type === 'create_draft'), 'the dropped edit stays dropped');

  await shell.page.tick();
  const check = fx.request(await fx.read(fx.mcp, jobId), 'check_now', `${jobId}-check`);
  ok(await fx.mcp('device_edits.act', check));
  await settle(shell.page);
  assert.deepEqual(await fx.result(fx.cli, check.requestId), {
    requestId: check.requestId, requestedBy, status: 'saved', revision: savedBefore.revision + 8,
    saves: await savesOf(fx, jobId, behind.slice(2)), settled: { requestId: behind[2]!, revision: savedBefore.revision + 3 },
  });
  assert.deepEqual(await sentOnce(fx, jobId, behind), behind.map(() => 1));
  await shell.page.close();
});
