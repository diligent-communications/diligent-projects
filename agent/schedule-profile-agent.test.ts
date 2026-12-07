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
import { findOperation, type OperationAnswer } from '../server/operations.ts';
import { createDeviceBridgeClient, type DeviceAdapter, type DeviceInventory } from '../src/offline/device-edits-bridge.ts';
import { pairTestProfile } from '../src/offline/device-pairing-fixture.ts';
import { createScheduleDeviceActions } from '../src/offline/schedule-device-edits.ts';
import { createScheduleProfile, storedScheduleJobs } from '../src/offline/schedule-profile.ts';
import { httpScheduleTransport } from '../src/schedule/http-transport.ts';
import type { ScheduleDocument } from '../src/schedule/model.ts';
import { editLocal, localFromServer, markSending, type LocalSchedule } from '../src/schedule/offline-draft.ts';
import { createScheduleDraftStorage, scheduleDraftKey, type KeyValueStorage } from '../src/schedule/storage.ts';
import { createScheduleSyncController, openScheduleDraft, syncScheduleOnce, type ScheduleTransport } from '../src/schedule/sync.ts';

// B4, first slice: a Schedule draft stored by this paired browser profile is listed and settled by an agent while the
// person is on another screen. The shell owns it only while no Schedule screen for the job is open in any tab, holds a
// sync controller only while a choice runs, and never moves the person's screen. Synthetic data only.

const root = fileURLToPath(new URL('..', import.meta.url));
const label = 'Synthetic Profile Agent';
const requestedBy = { kind: 'agent', label };
type Call = (operation: string, input?: Record<string, unknown>) => Promise<OperationAnswer>;
type DraftRead = {
  subject: string; version: string; availability: string;
  actions: Array<{ action: string; token: string }>;
  value: {
    jobId: string; saveState: string; device: ScheduleDocument; pending: LocalSchedule['pending'];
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

/** One browser profile's localStorage, shared by every tab, with its keys listable as the shell lists them. */
function profileStorage() {
  const values = new Map<string, string>();
  const backing: KeyValueStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
  return { backing, keys: () => [...values.keys()] };
}

/**
 * Web Locks as the shell uses them: a mounted screen holds its subject in shared mode in some tab, and a background
 * choice takes it exclusively only when no screen holds it. `seen` is what a lock query last reported, which can lag.
 */
function screenLocks() {
  const open = new Set<string>();
  let seen: Set<string> | null = null;
  const running = new Set<string>();
  return {
    open, running,
    lagging: () => { seen = new Set(open); return () => { seen = null; }; },
    openScreens: async () => new Set(seen ?? open),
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
  const directory = mkdtempSync(join(tmpdir(), 'projects-schedule-profile-'));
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
  const mcpClient = new Client({ name: 'synthetic-profile-agent', version: '0.0.0' });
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
  const profile = profileStorage();
  const storage = createScheduleDraftStorage(profile.backing);
  const appTransport = httpScheduleTransport((url, init) => fetch(`${api}${url}`, init));
  const locks = screenLocks();
  const lock = async <T>(_subject: string, run: () => Promise<T>) => run();
  // The desktop profile is paired the way the projects CLI and a pairing link pair it.
  await pairTestProfile(api, profile.backing);
  /** A tab of the paired profile: its mounted screens, and the shell inventory when it is the elected shell tab. */
  const tab = (shell?: { transport?: ScheduleTransport }) => {
    const adapters = new Map<string, DeviceAdapter>();
    const inventory: DeviceInventory | undefined = shell && createScheduleProfile({
      storage, keys: profile.keys, transport: shell.transport ?? appTransport,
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
  return { cli, mcp, storage, profile, appTransport, locks, tab };
}

/** A Schedule screen mounted in a tab: the workspace's adapter, its controller and its shared screen hold. */
function mountScreen(t: TestContext, fx: Awaited<ReturnType<typeof fixture>>, adapters: Map<string, DeviceAdapter>, jobId: string) {
  const opened = openScheduleDraft(fx.storage, jobId, null, 'unknown');
  let record = opened.record;
  const access = {
    get: () => record,
    set: (next: LocalSchedule) => {
      record = next;
      assert.equal(fx.storage.save(next), true);
    },
  };
  const controller = createScheduleSyncController(access, fx.appTransport);
  t.after(() => controller.dispose());
  const actions = createScheduleDeviceActions({
    jobId, storage: fx.storage, transport: fx.appTransport, ...access,
    clear: () => { fx.storage.remove(jobId); record = null; },
    emptyKnown: () => false, volatile: () => false, controller: () => controller, notice: () => {},
  });
  adapters.set(actions.adapter.subject, actions.adapter);
  fx.locks.open.add(actions.adapter.subject);
  return {
    ...access, controller, opened,
    unmount() {
      controller.dispose();
      if (adapters.get(actions.adapter.subject) === actions.adapter) adapters.delete(actions.adapter.subject);
      fx.locks.open.delete(actions.adapter.subject);
    },
  };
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

/**
 * Leave a stored conflict as the Schedule screen leaves it: the person renamed a task, the save met a newer revision
 * saved via CLI, and then they moved to another screen. Nothing of it is mounted afterwards.
 */
async function storedConflict(fx: Awaited<ReturnType<typeof fixture>>, jobId: string) {
  const local = rename(await seed(fx.cli, fx.appTransport, jobId), 'Device excavation');
  assert.equal(fx.storage.save(local), true);
  ok(await fx.cli('schedule.task.rename', { jobId, taskId: 'excavation', name: 'Saved excavation', baseRevision: 1, requestId: `${jobId}-compete` }));
  let record = local;
  await syncScheduleOnce({ get: () => record, set: (next) => { record = next; fx.storage.save(next); } }, fx.appTransport, { retryScheduled: false });
  assert.equal(record.saveState, 'conflict');
  return record;
}

async function listSchedule(call: Call, jobId: string) {
  const list = ok<{ status: string; subjects: Array<{ subject: string; availability: string; actions: unknown[] }> }>(await call('device_edits.list'));
  return { status: list.status, entry: list.subjects.find((item) => item.subject.endsWith(`/schedule/${jobId}`)) };
}

async function readSchedule(call: Call, jobId: string) {
  const { entry } = await listSchedule(call, jobId);
  assert.ok(entry, `schedule/${jobId} is listed`);
  return ok<DraftRead>(await call('device_edits.read', { subject: entry.subject }));
}

function inputFor(read: DraftRead, action: string, requestId: string) {
  const offer = read.actions.find((item) => item.action === action);
  assert.ok(offer, action);
  return { subject: read.subject, version: read.version, action, token: offer.token, requestId };
}

async function settle(page: { tick: () => Promise<void>; settled: () => Promise<void> | null }) {
  await page.tick();
  await page.settled();
}

test('the shell lists every stored Schedule draft, skips set-aside copies and the probe, and reads without repair', () => {
  assert.deepEqual(storedScheduleJobs([
    scheduleDraftKey('SYN-B'), scheduleDraftKey('SYN-A'), scheduleDraftKey('probe'),
    `${scheduleDraftKey('SYN-A')}.unreadable.2027-01-01T00:00:00.000Z`, 'diligent.draws.draft.v1:SYN-A', 'unrelated',
  ]), ['SYN-A', 'SYN-B']);
});

test('a stored Schedule conflict on another screen is listed fresh and settled once via CLI Keep and MCP Use saved', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const fx = await fixture(t);
  for (const keep of [true, false]) {
    const jobId = keep ? 'SYN-PROFILE-KEEP' : 'SYN-PROFILE-SAVED';
    await storedConflict(fx, jobId);

    // The page as it was: with no Schedule screen mounted, nothing offers the stored draft.
    const before = fx.tab();
    await before.page.tick();
    assert.deepEqual(await listSchedule(fx.cli, jobId), { status: 'unknown', entry: undefined });
    await before.page.close();

    const shell = fx.tab({});
    await shell.page.tick();
    const read = await readSchedule(keep ? fx.mcp : fx.cli, jobId);
    assert.equal(read.availability, 'fresh');
    assert.equal(read.value.saveState, 'conflict');
    assert.equal(excavation(read.value.device), 'Device excavation');
    assert.equal(excavation(read.value.comparison.saved), 'Saved excavation');
    assert.deepEqual(read.value.comparison.differences, ['Device excavation: renamed "Saved excavation"']);
    assert.deepEqual(read.actions.map(({ action }) => action), ['keep_device_copy', 'use_saved_copy']);

    const act = keep ? fx.cli : fx.mcp;
    const other = keep ? fx.mcp : fx.cli;
    const input = inputFor(read, keep ? 'keep_device_copy' : 'use_saved_copy', `${jobId}-choose`);
    refusal(await other('device_edits.act', { ...input, version: 'stale' }), 'device_state_changed');
    refusal(await other('device_edits.act', { ...input, token: 'other.token' }), 'wrong_session');
    const accepted = ok(await act('device_edits.act', input));
    assert.deepEqual(ok(await other('device_edits.act', input)), accepted);
    await settle(shell.page);
    assert.deepEqual(ok(await other('device_edits.result', { receiptId: input.requestId })), keep
      ? { requestId: input.requestId, requestedBy, status: 'saved', revision: 3 }
      : { requestId: input.requestId, requestedBy, status: 'applied_on_device' });
    const saved = await fx.appTransport.read(jobId);
    assert.ok(saved);
    assert.deepEqual(saved.history.map(({ revision }) => revision), keep ? [1, 2, 3] : [1, 2]);
    assert.equal(excavation(saved.document), keep ? 'Device excavation' : 'Saved excavation');
    const stored = fx.storage.peek(jobId) as LocalSchedule;
    assert.equal(stored.saveState, 'synced');
    assert.equal(stored.baseRevision, saved.revision);
    // Settled: still listed, now with nothing to choose, and the same request replays its receipt.
    await shell.page.tick();
    assert.deepEqual((await readSchedule(other, jobId)).actions, []);
    assert.deepEqual(ok(await act('device_edits.act', input)), accepted);
    await settle(shell.page);
    assert.equal((await fx.appTransport.read(jobId))?.revision, saved.revision);
    await shell.page.close();
  }
});

test('one owner per draft across navigation and tabs: an open Schedule screen owns it, and the shell takes it back when it closes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const fx = await fixture(t);
  const jobId = 'SYN-PROFILE-TABS';
  await storedConflict(fx, jobId);
  const shell = fx.tab({});
  const screenTab = fx.tab();
  await shell.page.tick();
  const background = await readSchedule(fx.mcp, jobId);

  // The person opens Schedule for the job in another tab. Only that tab offers it now, and the shell's token is refused.
  const screen = mountScreen(t, fx, screenTab.adapters, jobId);
  await screenTab.page.tick();
  await shell.page.tick();
  const onScreen = await readSchedule(fx.cli, jobId);
  assert.equal(onScreen.availability, 'fresh');
  assert.equal(onScreen.version, background.version);
  assert.notEqual(onScreen.actions[0]?.token.split('.')[0], background.actions[0]?.token.split('.')[0]);
  refusal(await fx.cli('device_edits.act', inputFor(background, 'keep_device_copy', 'shell-token-while-screen-open')), 'device_not_live');

  // A lock query that lags behind a screen opening still cannot let the shell act: the claim finds the screen.
  screen.unmount();
  await screenTab.page.close();
  await shell.page.tick();
  const back = await readSchedule(fx.mcp, jobId);
  assert.equal(back.availability, 'fresh');
  const raced = inputFor(back, 'use_saved_copy', 'shell-raced-by-screen');
  ok(await fx.mcp('device_edits.act', raced));
  const resume = fx.locks.lagging();
  const reopened = mountScreen(t, fx, fx.tab().adapters, jobId);
  await settle(shell.page);
  resume();
  const racedResult = ok(await fx.cli('device_edits.result', { receiptId: raced.requestId }));
  assert.equal(racedResult.status, 'refused');
  assert.equal((racedResult.cause as { code: string }).code, 'device_not_live');
  assert.equal((fx.storage.peek(jobId) as LocalSchedule).saveState, 'conflict', 'the shell changed nothing');
  reopened.unmount();

  // Competing shell-less tabs offer nothing for a draft no screen holds; the elected shell tab is its one owner.
  const plain = fx.tab();
  await plain.page.tick();
  await shell.page.tick();
  const owners = await readSchedule(fx.cli, jobId);
  assert.equal(owners.actions[0]?.token.split('.')[0], back.actions[0]?.token.split('.')[0]);
  const input = inputFor(owners, 'keep_device_copy', 'shell-keeps-after-handoff');
  ok(await fx.cli('device_edits.act', input));
  await settle(shell.page);
  assert.deepEqual(ok(await fx.mcp('device_edits.result', { receiptId: input.requestId })), {
    requestId: input.requestId, requestedBy, status: 'saved', revision: 3,
  });
  await plain.page.close();
  await shell.page.close();
});

test('a Schedule screen opened in the shell tab mid-send stops the background writing; the screen settles the send once', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const fx = await fixture(t);
  const jobId = 'SYN-PROFILE-HANDOFF';
  await storedConflict(fx, jobId);
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reached = () => {};
  const sending = new Promise<void>((resolve) => { reached = resolve; });
  const held: ScheduleTransport = {
    ...fx.appTransport,
    save: async (request) => {
      const answer = await fx.appTransport.save(request);
      reached();
      await gate;
      return answer;
    },
  };
  const shell = fx.tab({ transport: held });
  await shell.page.tick();
  const read = await readSchedule(fx.mcp, jobId);
  const input = inputFor(read, 'keep_device_copy', 'handoff-keep');
  ok(await fx.cli('device_edits.act', input));
  await shell.page.tick();
  await sending;
  // The person opens Schedule in this very tab while the save is in flight. The draft still says `sending`, which the
  // screen loads as unknown and settles from the server's history.
  const screen = mountScreen(t, fx, shell.adapters, jobId);
  assert.equal(screen.opened.loaded.status === 'loaded' && screen.opened.loaded.recoveredFromSending, true);
  release();
  await shell.page.settled();
  assert.deepEqual(ok(await fx.mcp('device_edits.result', { receiptId: input.requestId })), {
    requestId: input.requestId, requestedBy, status: 'outcome_unknown', appliedOnDevice: true,
  });
  assert.equal((fx.storage.peek(jobId) as LocalSchedule).saveState, 'sending', 'the background wrote nothing after the screen opened');
  await screen.controller.checkNow();
  const saved = await fx.appTransport.read(jobId);
  assert.deepEqual(saved?.history.map(({ revision }) => revision), [1, 2, 3]);
  assert.equal(screen.get()?.saveState, 'synced');
  assert.equal(screen.get()?.baseRevision, 3);
  assert.equal(excavation(saved!.document), 'Device excavation');
  screen.unmount();
  await shell.page.close();
});

test('closed, restarted and unreadable profiles: last seen is read-only, a send left by a closed page is checked once', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const fx = await fixture(t);
  const jobId = 'SYN-PROFILE-RESTART';
  const local = rename(await seed(fx.cli, fx.appTransport, jobId), 'Interrupted excavation');
  // The Schedule screen sent this save, the API stored it, and the page closed before the answer: still `sending`.
  const interrupted = markSending(local, Date.now());
  await fx.appTransport.save({ jobId, requestId: interrupted.pending!.requestId, baseRevision: 1, schedule: interrupted.pending!.document });
  assert.equal(fx.storage.save(interrupted), true);

  const shell = fx.tab({});
  await shell.page.tick();
  const read = await readSchedule(fx.cli, jobId);
  assert.equal(read.value.saveState, 'sending');
  assert.deepEqual(read.actions.map(({ action }) => action), ['check_now']);
  assert.equal((fx.storage.peek(jobId) as LocalSchedule).saveState, 'sending', 'listing recovered nothing');

  // Closed: the last-seen copy has no choices and nothing can be queued for later.
  await shell.page.close();
  const last = ok<DraftRead>(await fx.mcp('device_edits.read', { subject: read.subject }));
  assert.equal(last.availability, 'last_seen');
  assert.deepEqual(last.actions, []);
  refusal(await fx.mcp('device_edits.act', inputFor(read, 'check_now', 'closed-check')), 'device_not_live');

  // Restarted on the same profile: a fresh session offers the same draft. The closed session's token stays dead.
  const restarted = fx.tab({});
  await restarted.page.tick();
  const fresh = await readSchedule(fx.mcp, jobId);
  assert.equal(fresh.version, read.version);
  refusal(await fx.cli('device_edits.act', inputFor(read, 'check_now', 'old-session-check')), 'device_not_live');
  const check = inputFor(fresh, 'check_now', 'restart-check');
  ok(await fx.mcp('device_edits.act', check));
  await settle(restarted.page);
  assert.deepEqual(ok(await fx.cli('device_edits.result', { receiptId: check.requestId })), {
    requestId: check.requestId, requestedBy, status: 'saved', revision: 2,
  });
  assert.equal((await fx.appTransport.read(jobId))?.history.length, 2, 'checked, not sent again');
  assert.equal((fx.storage.peek(jobId) as LocalSchedule).saveState, 'synced');

  // A damaged draft is listed as unreadable with nothing to choose, left in place, and does not hide the others.
  fx.profile.backing.setItem(scheduleDraftKey('SYN-PROFILE-DAMAGED'), '{"version":1,');
  await restarted.page.tick();
  const damaged = await readSchedule(fx.cli, 'SYN-PROFILE-DAMAGED');
  assert.equal(damaged.value.saveState, 'unreadable');
  assert.deepEqual(damaged.actions, []);
  assert.equal(fx.profile.backing.getItem(scheduleDraftKey('SYN-PROFILE-DAMAGED')), '{"version":1,');
  assert.equal((await listSchedule(fx.mcp, jobId)).entry?.availability, 'fresh');
  await restarted.page.close();

  // Storage this page cannot list or keep: the inventory is unknown, never an empty list.
  const blind = createScheduleProfile({
    storage: fx.storage, keys: () => null, transport: fx.appTransport,
    openScreens: fx.locks.openScreens, withoutScreen: fx.locks.withoutScreen,
  });
  assert.equal(await blind(), null);
  const volatile = createScheduleProfile({
    storage: createScheduleDraftStorage(null), keys: fx.profile.keys, transport: fx.appTransport,
    openScreens: fx.locks.openScreens, withoutScreen: fx.locks.withoutScreen,
  });
  assert.equal(await volatile(), null);
});
