import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window, type HTMLInputElement } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import { createJobStore, type JobStore } from '../../server/job-store.ts';
import { httpStatus, runOperation } from '../../server/operations.ts';
import { openDeviceScreens, withoutDeviceScreen } from '../offline/device-edits-bridge.ts';
import type { DeviceOutcome } from '../offline/device-edits.ts';
import { createScheduleProfile } from '../offline/schedule-profile.ts';
import { httpScheduleTransport } from './http-transport.ts';
import { editLocal, localFromServer, markSending, type LocalSchedule } from './offline-draft.ts';
import { createScheduleDraftStorage, scheduleDraftKey } from './storage.ts';
import { syncScheduleOnce, type ScheduleSaveAnswer, type ScheduleSaveRequest, type ScheduleTransport } from './sync.ts';

// B4 Schedule ownership across tabs, on the real Schedule route, sync controller and device storage. A background
// choice from the elected shell tab holds the job's exclusive screen lock while its save is in flight. A Schedule
// screen opened for that job in another tab must not load, edit, sync or save the draft until the choice ends: one
// writer at a time. Web Locks follow the spec's queueing (shared and exclusive modes, ifAvailable, signal, query) in
// one shared lock manager, as tabs of one browser profile share it. Synthetic data only.

const root = fileURLToPath(new URL('../..', import.meta.url));
// The paired desktop page: the local API's literal loopback origin.
const window = new Window({ url: 'http://127.0.0.1:5199/', settings: { enableJavaScriptEvaluation: false } });
const document = window.document;
type Request = { name: string; mode: 'shared' | 'exclusive'; grant: () => void };
const held: Array<{ name: string; mode: 'shared' | 'exclusive' }> = [];
const queue: Request[] = [];
function grantable(request: { name: string; mode: string }, ahead: Request[]) {
  const conflicts = (other: { mode: string }) => request.mode === 'exclusive' || other.mode === 'exclusive';
  return !held.some((lock) => lock.name === request.name && conflicts(lock))
    && !ahead.some((other) => other.name === request.name && conflicts(other));
}
function pump() {
  for (let index = 0; index < queue.length; index += 1) {
    const request = queue[index]!;
    if (grantable(request, queue.slice(0, index))) {
      queue.splice(index, 1);
      index -= 1;
      request.grant();
    }
  }
}
const locks = {
  request<T>(name: string, ...args: unknown[]): Promise<T> {
    const callback = args.pop() as (lock: { name: string; mode: string } | null) => Promise<T> | T;
    const options = (args[0] ?? {}) as { mode?: 'shared' | 'exclusive'; ifAvailable?: boolean; signal?: AbortSignal };
    const mode = options.mode ?? 'exclusive';
    const run = async () => {
      const lock = { name, mode };
      held.push(lock);
      try {
        return await callback(lock);
      } finally {
        held.splice(held.indexOf(lock), 1);
        pump();
      }
    };
    if (options.ifAvailable) {
      return grantable({ name, mode }, queue) ? run() : Promise.resolve(callback(null));
    }
    return new Promise<T>((resolve, reject) => {
      const request: Request = { name, mode, grant: () => void run().then(resolve, reject) };
      if (options.signal?.aborted) return reject(new DOMException('aborted', 'AbortError'));
      options.signal?.addEventListener('abort', () => {
        const index = queue.indexOf(request);
        if (index !== -1) {
          queue.splice(index, 1);
          reject(new DOMException('aborted', 'AbortError'));
        }
      });
      queue.push(request);
      pump();
    });
  },
  async query() {
    return { held: held.map((lock) => ({ ...lock })), pending: queue.map(({ name, mode }) => ({ name, mode })) };
  },
};
const browserGlobals = {
  window, document, location: window.location, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, HTMLElement: window.HTMLElement,
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  getComputedStyle: window.getComputedStyle.bind(window), matchMedia: window.matchMedia.bind(window),
};
let vite: ViteDevServer;
let createRoot: typeof import('react-dom/client').createRoot;
let ScheduleRoute: typeof import('./ScheduleRoute.tsx').ScheduleRoute;

before(async () => {
  window.happyDOM.setViewport({ width: 1318, height: 900 });
  Object.assign(globalThis, browserGlobals);
  Object.defineProperty(globalThis.navigator, 'locks', { value: locks, configurable: true });
  ({ createRoot } = await import('react-dom/client'));
  vite = await createServer({
    root, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ ScheduleRoute } = await vite.ssrLoadModule('/src/schedule/ScheduleRoute.tsx'));
});

after(async () => {
  await vite?.close();
  await window.close();
  Reflect.deleteProperty(globalThis.navigator, 'locks');
  for (const key of Object.keys(browserGlobals)) Reflect.deleteProperty(globalThis, key);
});

const person = { kind: 'person' } as const;
const agent = { kind: 'agent', label: 'Synthetic Profile Agent' } as const;

function call(store: JobStore, name: string, input: Record<string, unknown>, actor: typeof person | typeof agent = agent) {
  const answer = runOperation(store, name, input, actor);
  assert.ok(answer.ok, JSON.stringify(answer));
  return answer.result as Record<string, unknown>;
}

function excavation(record: LocalSchedule | { document: LocalSchedule['document'] } | null | undefined) {
  return record?.document.tasks.find((task) => task.taskId === 'excavation')?.name;
}

/**
 * A synthetic local API and one browser profile's storage. The screen reaches the API through the page's own fetch;
 * its schedule saves are counted so a second writer is visible.
 */
function profile(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-schedule-ownership-'));
  const store = createJobStore(directory);
  window.localStorage.clear();
  t.after(() => {
    window.localStorage.clear();
    rmSync(directory, { recursive: true, force: true });
  });
  const screenSaves: ScheduleSaveRequest[] = [];
  const api = async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const name = String(url).match(/^\/api\/operations\/([a-z_.]+)$/)?.[1];
    assert.ok(name, String(url));
    const { input, actor } = JSON.parse(String(options?.body)) as { input: Record<string, unknown>; actor: typeof person };
    const answer = runOperation(store, name, input, actor);
    return new Response(JSON.stringify(answer), { status: httpStatus(answer) });
  };
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    if (String(url).endsWith('/schedule.save')) screenSaves.push((JSON.parse(String(options?.body)) as { input: ScheduleSaveRequest }).input);
    return api(url, options);
  });
  const storage = createScheduleDraftStorage(window.localStorage);
  const transport = httpScheduleTransport(api as typeof fetch);
  const keyWrites: string[] = [];
  const setItem = window.localStorage.setItem.bind(window.localStorage);
  t.mock.method(window.localStorage, 'setItem', (key: string, value: string) => {
    keyWrites.push(key);
    setItem(key, value);
  });
  return { store, storage, transport, screenSaves, keyWrites };
}

/** The person's Schedule conflict as the screen leaves it: their rename met a CLI rename saved meanwhile. */
async function storedConflict(fx: ReturnType<typeof profile>, jobId: string) {
  call(fx.store, 'job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '1 Synthetic Street' });
  call(fx.store, 'schedule.start', { jobId, anchorDate: '2027-03-01', requestId: `${jobId}-start` });
  const saved = await fx.transport.read(jobId);
  assert.ok(saved);
  let record = editLocal(localFromServer(jobId, saved), { kind: 'rename', taskId: 'excavation', name: 'Device excavation' });
  fx.storage.save(record);
  call(fx.store, 'schedule.task.rename', { jobId, taskId: 'excavation', name: 'Saved excavation', baseRevision: 1, requestId: `${jobId}-compete` });
  await syncScheduleOnce({ get: () => record, set: (next) => { record = next; fx.storage.save(next); } }, fx.transport, { retryScheduled: false });
  assert.equal(record.saveState, 'conflict');
  return record;
}

/** Let the screen's effects, its server read and its controller run. */
async function settle() {
  for (let round = 0; round < 6; round += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
  }
}

function mountScreen(t: TestContext, jobId: string) {
  const container = document.createElement('div');
  document.body.append(container);
  const app = createRoot(container as unknown as HTMLElement);
  let mounted = true;
  const unmount = async () => {
    if (!mounted) return;
    mounted = false;
    await act(async () => app.unmount());
    container.remove();
  };
  t.after(unmount);
  const button = (label: string) => [...container.querySelectorAll('button')].find((item) => item.textContent?.trim() === label) ?? null;
  return {
    render: () => act(async () => app.render(createElement(ScheduleRoute, { jobId }))),
    /** What the person can see and use in this tab: the loading line, the edit entry point and any sync notice. */
    view: () => ({
      opening: (container.textContent ?? '').includes('Opening the schedule'),
      addTask: button('+ Add task') !== null,
      notice: container.querySelector('.sync-notice')?.textContent ?? null,
    }),
    /** The person's own edit: Add task, typed and submitted in this tab. */
    async addTask(name: string) {
      await act(async () => { (button('+ Add task') as unknown as { click: () => void }).click(); });
      const form = container.querySelector('form[aria-label="Add task"]')!;
      const input = form.querySelector('input')! as unknown as HTMLInputElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, name);
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
      });
      await act(async () => { form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
    },
    unmount,
  };
}

/** Readbacks kept with the run: saved revisions, request IDs and the new tab's view at each step. */
function readback(step: string, value: unknown) {
  console.log(`READBACK ${step} ${JSON.stringify(value)}`);
}

test('a Schedule screen opened in another tab waits while a background choice holds the draft mid-save, then owns it alone', async (t) => {
  const fx = profile(t);
  const jobId = 'SYN-OWNER-CROSS';
  await storedConflict(fx, jobId);
  const other = 'SYN-OWNER-OTHER';
  call(fx.store, 'job.create', { jobId: other, customerName: 'Synthetic Customer', siteLabel: '2 Synthetic Street' });
  call(fx.store, 'schedule.start', { jobId: other, anchorDate: '2027-03-01', requestId: `${other}-start` });

  // The elected shell tab's background owner, with its save held in flight before it reaches the API.
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reached = () => {};
  const inFlight = new Promise<void>((resolve) => { reached = resolve; });
  const gated: ScheduleTransport = {
    ...fx.transport,
    save: async (request): Promise<ScheduleSaveAnswer> => {
      reached();
      await gate;
      return fx.transport.save(request);
    },
  };
  const inventory = createScheduleProfile({
    storage: fx.storage, keys: () => Array.from({ length: window.localStorage.length }, (_, index) => window.localStorage.key(index)!),
    transport: gated, openScreens: openDeviceScreens, withoutScreen: withoutDeviceScreen,
  });
  const owner = (await inventory())?.find((adapter) => adapter.subject === `schedule/${jobId}`);
  assert.ok(owner);
  const snapshot = await owner.scan();
  assert.ok(snapshot);
  let applied = false;
  const choice: Promise<DeviceOutcome> = owner.run(
    { requestId: 'synthetic-keep', subject: owner.subject, version: snapshot.version, action: 'keep_device_copy', token: 't', expiresAt: Date.now() + 60_000 },
    () => { applied = true; }, () => true,
  );
  await inFlight;
  const chosen = fx.storage.peek(jobId) as LocalSchedule;
  assert.equal(chosen.saveState, 'sending');
  const requestId = chosen.pending!.requestId;
  const before = (await fx.transport.read(jobId))!;
  readback('saved-before-block', { revision: before.revision, requestIds: before.history.map((entry) => entry.requestId), chosenRequestId: requestId });
  assert.equal(before.revision, 2);

  // The person opens Schedule for the same job in another tab while that save is in flight.
  const writesBefore = fx.keyWrites.filter((key) => key === scheduleDraftKey(jobId)).length;
  const draftBefore = window.localStorage.getItem(scheduleDraftKey(jobId));
  const screen = mountScreen(t, jobId);
  await screen.render();
  await settle();
  const during = (await fx.transport.read(jobId))!;
  const blocked = {
    view: screen.view(),
    screenSaves: fx.screenSaves.map((request) => request.requestId),
    draftWrites: fx.keyWrites.filter((key) => key === scheduleDraftKey(jobId)).length - writesBefore,
    draftUnchanged: window.localStorage.getItem(scheduleDraftKey(jobId)) === draftBefore,
    revision: during.revision,
  };
  readback('new-tab-during-block', blocked);
  assert.deepEqual(blocked, {
    view: { opening: true, addTask: false, notice: null }, screenSaves: [], draftWrites: 0, draftUnchanged: true, revision: 2,
  }, 'while the background holds the draft, the other tab neither offers edits nor syncs, saves or writes it');

  // An unrelated job's Schedule opens at once in that tab meanwhile.
  const unrelated = mountScreen(t, other);
  await unrelated.render();
  await settle();
  assert.deepEqual(unrelated.view(), { opening: false, addTask: true, notice: null });
  await unrelated.unmount();

  // The choice ends: its one save lands with its original request ID, then the waiting screen takes over.
  release();
  assert.deepEqual(await choice, { status: 'saved', revision: 3 });
  assert.equal(applied, true);
  await settle();
  const saved = (await fx.transport.read(jobId))!;
  readback('saved-after-block', { revision: saved.revision, requestIds: saved.history.map((entry) => entry.requestId) });
  assert.equal(saved.revision, 3);
  assert.deepEqual(saved.history.map((entry) => entry.requestId), [before.history[0]!.requestId, `${jobId}-compete`, requestId]);
  assert.equal(fx.screenSaves.length, 0, 'the screen sent nothing for the chosen save');
  const replay = await fx.transport.save({ jobId, requestId, baseRevision: chosen.pending!.baseRevision, schedule: chosen.pending!.document });
  readback('original-request-replay', replay.kind === 'accepted' ? { kind: replay.kind, requestId: replay.requestId, revision: replay.revision } : replay);
  assert.equal(replay.kind === 'accepted' && replay.revision, 3, 'replaying the original request returns its revision');
  assert.equal((await fx.transport.read(jobId))!.revision, 3);
  const stored = fx.storage.peek(jobId) as LocalSchedule;
  const handedOver = { view: screen.view(), saveState: stored.saveState, baseRevision: stored.baseRevision, excavation: excavation(stored) };
  readback('new-tab-after-handoff', handedOver);
  assert.deepEqual(handedOver, {
    view: { opening: false, addTask: true, notice: null }, saveState: 'synced', baseRevision: 3, excavation: 'Device excavation',
  });

  // Once it owns the draft, the person's edit in that tab saves as usual, once, with a new request ID.
  await screen.addTask('Synthetic punch list');
  await settle();
  const edited = (await fx.transport.read(jobId))!;
  readback('saved-after-person-edit', { revision: edited.revision, screenSaves: fx.screenSaves.map((request) => request.requestId) });
  assert.equal(edited.revision, 4);
  assert.ok(edited.document.tasks.some((task) => task.name === 'Synthetic punch list'));
  assert.equal(excavation(edited), 'Device excavation');
  assert.equal(fx.screenSaves.length, 1);
  assert.notEqual(fx.screenSaves[0]!.requestId, requestId);
  await screen.unmount();
});

test('with no background choice running, a send left by a closed page opens at once and is checked, never sent twice', async (t) => {
  const fx = profile(t);
  const jobId = 'SYN-OWNER-RECOVER';
  call(fx.store, 'job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '3 Synthetic Street' });
  call(fx.store, 'schedule.start', { jobId, anchorDate: '2027-03-01', requestId: `${jobId}-start` });
  const saved = (await fx.transport.read(jobId))!;
  const sending = markSending(editLocal(localFromServer(jobId, saved), { kind: 'rename', taskId: 'excavation', name: 'Interrupted excavation' }), Date.now());
  // The API stored the save; the page closed before its answer, so the draft still says `sending`.
  await fx.transport.save({ jobId, requestId: sending.pending!.requestId, baseRevision: 1, schedule: sending.pending!.document });
  fx.storage.save(sending);
  const screen = mountScreen(t, jobId);
  await screen.render();
  await settle();
  const view = screen.view();
  readback('recovery-view', view);
  assert.deepEqual(view, {
    opening: false, addTask: true,
    notice: 'The page closed while a save was being sent. The server will be checked before anything is sent again.',
  });
  const stored = fx.storage.peek(jobId) as LocalSchedule;
  assert.equal(stored.saveState, 'synced');
  assert.equal(stored.baseRevision, 2);
  assert.equal(fx.screenSaves.length, 0, 'checked from history, not sent again');
  assert.equal((await fx.transport.read(jobId))!.history.length, 2);
  await screen.unmount();
});
