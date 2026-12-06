import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import { createJobStore, type JobStore } from '../../server/job-store.ts';
import { httpStatus, runOperation } from '../../server/operations.ts';
import { openDeviceScreens, withoutDeviceScreen } from '../offline/device-edits-bridge.ts';
import type { DeviceOutcome } from '../offline/device-edits.ts';
import { createDrawsProfile } from '../offline/draws-profile.ts';
import { createDrawsDraftStorage, peekDrawsDraft } from './draft-storage.ts';
import { drawsDraftTransport, syncDrawsOnce, type DrawsTransport } from './draft-sync.ts';
import type { DrawBook } from './model.ts';
import { enqueue, localFromServer, markSending, type DrawsSend, type LocalDraws } from './offline-draft.ts';

// B4 Draws ownership across tabs, on the real Draws route, workspace, sync controller and device storage. A background
// choice from the elected shell tab holds the job's exclusive screen lock while its save is in flight. A Draws screen
// opened for that job in another tab must not load, edit, sync or save the draft until the choice ends: one writer at a
// time. Web Locks follow the spec's queueing (shared and exclusive modes, ifAvailable, signal, query) in one shared lock
// manager, as tabs of one browser profile share it. Synthetic data only.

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
let DrawsRoute: typeof import('./DrawsRoute.tsx').DrawsRoute;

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
  ({ DrawsRoute } = await vite.ssrLoadModule('/src/draws/DrawsRoute.tsx'));
});

after(async () => {
  await vite?.close();
  await window.close();
  Reflect.deleteProperty(globalThis.navigator, 'locks');
  for (const key of Object.keys(browserGlobals)) Reflect.deleteProperty(globalThis, key);
});

const agent = { kind: 'agent', label: 'Synthetic Draws Profile Agent' } as const;
const lineId = 'carpet';
const draftKey = (jobId: string) => `diligent.draws.draft.v1:${jobId}`;

function hasDraw(book: DrawBook, drawId: string) {
  return book.draws.some((draw) => draw.drawId === drawId);
}

/**
 * A synthetic local API and one browser profile's storage. The screen reaches the API through the page's own fetch;
 * its Draws writes are counted so a second writer is visible.
 */
function profile(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-draws-ownership-'));
  const store = createJobStore(directory);
  window.localStorage.clear();
  t.after(() => {
    window.localStorage.clear();
    rmSync(directory, { recursive: true, force: true });
  });
  const screenWrites: Array<{ operation: string; requestId: string }> = [];
  const api = async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const name = String(url).match(/^\/api\/operations\/([a-z_.]+)$/)?.[1];
    if (!name) return new Response(JSON.stringify({ ok: false, error: { code: 'not_found', message: 'Not found.' } }), { status: 404 });
    const { input, actor } = JSON.parse(String(options?.body)) as { input: Record<string, unknown>; actor: { kind: 'person' } };
    const answer = runOperation(store, name, input, actor);
    return new Response(JSON.stringify(answer), { status: httpStatus(answer) });
  };
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const name = String(url).match(/^\/api\/operations\/(draws\.[a-z_]+)$/)?.[1];
    const input = name && options?.body ? (JSON.parse(String(options.body)) as { input: { requestId?: string } }).input : null;
    if (name && input?.requestId) screenWrites.push({ operation: name, requestId: input.requestId });
    return api(url, options);
  });
  const storage = createDrawsDraftStorage(window.localStorage);
  const transport = drawsDraftTransport(api as typeof fetch);
  const keyWrites: string[] = [];
  const setItem = window.localStorage.setItem.bind(window.localStorage);
  t.mock.method(window.localStorage, 'setItem', (key: string, value: string) => {
    keyWrites.push(key);
    setItem(key, value);
  });
  return { store, storage, transport, screenWrites, keyWrites };
}

function call(store: JobStore, operation: string, input: Record<string, unknown>) {
  const answer = runOperation(store, operation, input, agent, () => new Date().toISOString());
  assert.ok(answer.ok, JSON.stringify(answer));
  return answer.result as Record<string, unknown>;
}

/** A job with an accepted estimate, so it has a Draw book; its draft is stored synced on this device. */
async function seed(fx: ReturnType<typeof profile>, jobId: string) {
  call(fx.store, 'job.create', { jobId, customerName: 'Sample Customer', siteLabel: '100 Synthetic Street' });
  const step = (operation: string, input: Record<string, unknown>) => call(fx.store, operation, { jobId, requestId: `${jobId}-${operation}`, ...input });
  step('estimate.start', { baseRevision: 1 });
  step('estimate.set_manual_cost', { baseRevision: 2, lineId, manualCostCents: 20_000 });
  step('estimate.set_quantity', { baseRevision: 3, lineId: 'exterior-doors', quantity: 1 });
  step('estimate.set_tax_rate', { baseRevision: 4, taxRateBps: 0 });
  step('estimate.accept', { contingencyCents: 100_000 });
  const record = localFromServer(jobId, await fx.transport.read(jobId));
  assert.ok(fx.storage.save(record));
  return record;
}

/** The person's Draws conflict as the screen leaves it: their offline draft met a draft saved elsewhere meanwhile. */
async function storedConflict(fx: ReturnType<typeof profile>, jobId: string) {
  let record = await seed(fx, jobId);
  for (const [index, command] of ([
    { type: 'create_draft', drawId: 'device-draft' },
    { type: 'set_line_note', drawId: 'device-draft', lineId, note: 'Synthetic device note' },
  ] as const).entries()) {
    const queued = enqueue(record, command, () => `${jobId}-page-${index + 1}`);
    assert.ok(queued.ok);
    record = queued.record;
  }
  assert.ok(fx.storage.save(record));
  call(fx.store, 'draws.create_draft', { jobId, drawId: 'saved-elsewhere', baseRevision: record.base.revision, requestId: `${jobId}-compete` });
  await syncDrawsOnce({ get: () => record, set: (next) => { record = next; fx.storage.save(next); } }, fx.transport, { retryScheduled: false });
  assert.equal(record.saveState, 'conflict');
  return record;
}

/** Let the screen's effects, its reads and its controller run. */
async function settle() {
  for (let round = 0; round < 8; round += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
  }
}

function mountScreen(t: TestContext, jobId: string, base: { book: DrawBook; revision: number; invoices: Record<string, never> }) {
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
    render: () => act(async () => app.render(createElement(DrawsRoute, {
      jobId, standing: { kind: 'accepted', state: base, source: 'server' }, onReload: () => {},
    }))),
    /** What the person can see and use in this tab: the loading line, the edit entry point and any two-version panel. */
    view: () => ({
      opening: (container.textContent ?? '').includes('Opening Draws'),
      newDraft: button('New draft') !== null,
      twoVersions: container.querySelector('[aria-label="Draws have two versions"]') !== null,
    }),
    /** The person's own edit: New draft in this tab. */
    async newDraft() {
      await act(async () => { (button('New draft') as unknown as { click: () => void }).click(); });
    },
    unmount,
  };
}

/** Readbacks kept with the run: saved revisions, request IDs and the new tab's view at each step. */
function readback(step: string, value: unknown) {
  console.log(`READBACK ${step} ${JSON.stringify(value)}`);
}

test('a Draws screen opened in another tab waits while a background choice holds the draft mid-save, then owns it alone', async (t) => {
  const fx = profile(t);
  const jobId = 'SYN-DRAWS-OWNER-CROSS';
  const conflict = await storedConflict(fx, jobId);
  const other = 'SYN-DRAWS-OWNER-OTHER';
  await seed(fx, other);

  // The elected shell tab's background owner, with its first send held in flight before it reaches the API.
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reached = () => {};
  const inFlight = new Promise<void>((resolve) => { reached = resolve; });
  const backgroundSends: DrawsSend[] = [];
  const gated: DrawsTransport = {
    ...fx.transport,
    send: async (request) => {
      backgroundSends.push(request);
      reached();
      await gate;
      return fx.transport.send(request);
    },
  };
  const inventory = createDrawsProfile({
    peek: (id) => peekDrawsDraft(id, window.localStorage), save: (record) => fx.storage.save(record), durable: true,
    keys: () => Array.from({ length: window.localStorage.length }, (_, index) => window.localStorage.key(index)!),
    transport: gated, openScreens: openDeviceScreens, withoutScreen: withoutDeviceScreen,
  });
  const owner = (await inventory())?.find((adapter) => adapter.subject === `draws/${jobId}`);
  assert.ok(owner);
  const snapshot = await owner.scan();
  assert.ok(snapshot);
  assert.deepEqual(snapshot.actions.map(({ action }) => action), ['send_my_edits', 'use_saved_copy']);
  let applied = false;
  const choice: Promise<DeviceOutcome> = owner.run(
    { requestId: 'synthetic-send', subject: owner.subject, version: snapshot.version, action: 'send_my_edits', token: 't', expiresAt: Date.now() + 60_000 },
    () => { applied = true; }, () => true,
  );
  await inFlight;
  const chosen = peekDrawsDraft(jobId, window.localStorage) as LocalDraws;
  assert.equal(chosen.saveState, 'sending');
  const requestIds = chosen.queue.map(({ requestId }) => requestId);
  const before = await fx.transport.read(jobId);
  readback('saved-before-block', { revision: before.revision, competing: conflict.conflict!.serverRevision, chosenRequestIds: requestIds });
  assert.equal(before.revision, conflict.conflict!.serverRevision);

  // The person opens Draws for the same job in another tab while that save is in flight.
  const writesBefore = fx.keyWrites.filter((key) => key === draftKey(jobId)).length;
  const draftBefore = window.localStorage.getItem(draftKey(jobId));
  const screen = mountScreen(t, jobId, before as never);
  await screen.render();
  await settle();
  const during = await fx.transport.read(jobId);
  const blocked = {
    view: screen.view(),
    screenWrites: fx.screenWrites.map(({ requestId }) => requestId),
    draftWrites: fx.keyWrites.filter((key) => key === draftKey(jobId)).length - writesBefore,
    draftUnchanged: window.localStorage.getItem(draftKey(jobId)) === draftBefore,
    revision: during.revision,
  };
  readback('new-tab-during-block', blocked);
  assert.deepEqual(blocked, {
    view: { opening: true, newDraft: false, twoVersions: false }, screenWrites: [], draftWrites: 0, draftUnchanged: true, revision: before.revision,
  }, 'while the background holds the draft, the other tab neither offers edits nor syncs, saves or writes it');

  // An unrelated job's Draws opens at once in that tab meanwhile.
  const unrelated = mountScreen(t, other, await fx.transport.read(other) as never);
  await unrelated.render();
  await settle();
  assert.deepEqual(unrelated.view(), { opening: false, newDraft: true, twoVersions: false });
  await unrelated.unmount();

  // The choice ends: its sends land with their own request IDs, then the waiting screen takes over.
  release();
  const outcome = await choice;
  assert.equal(applied, true);
  await settle();
  const saved = await fx.transport.read(jobId);
  readback('choice-outcome', outcome);
  assert.deepEqual(outcome, {
    status: 'saved', revision: before.revision + 2,
    saves: requestIds.map((requestId, index) => ({ requestId, revision: before.revision + index + 1 })),
  });
  assert.deepEqual(backgroundSends.map(({ requestId }) => requestId), requestIds);
  assert.equal(fx.screenWrites.length, 0, 'the screen sent nothing for the chosen save');
  const history = (call(fx.store, 'draws.history', { jobId }) as { data: Array<{ requestId: string; revision: number }> }).data;
  readback('saved-after-block', { revision: saved.revision, lastRequestIds: history.slice(-2).map(({ requestId }) => requestId) });
  assert.deepEqual(history.slice(-2).map(({ requestId }) => requestId), requestIds);
  assert.equal(hasDraw(saved.book, 'device-draft') && hasDraw(saved.book, 'saved-elsewhere'), true);
  // Replaying the original requests returns their revisions and writes nothing.
  const replays = [];
  for (const request of backgroundSends) {
    const answer = await fx.transport.send(request);
    replays.push(answer.ok ? { requestId: answer.requestId, revision: answer.revision } : answer);
  }
  readback('original-request-replay', replays);
  assert.deepEqual(replays, requestIds.map((requestId, index) => ({ requestId, revision: before.revision + 1 + index })));
  assert.equal((await fx.transport.read(jobId)).revision, saved.revision);
  const stored = peekDrawsDraft(jobId, window.localStorage) as LocalDraws;
  const handedOver = {
    view: screen.view(), saveState: stored.saveState, baseRevision: stored.base.revision,
    deviceNote: stored.base.book.draws.find((draw) => draw.drawId === 'device-draft')?.entries.find((entry) => entry.lineId === lineId)?.note,
  };
  readback('new-tab-after-handoff', handedOver);
  assert.deepEqual(handedOver, {
    view: { opening: false, newDraft: true, twoVersions: false }, saveState: 'synced', baseRevision: saved.revision, deviceNote: 'Synthetic device note',
  });

  // Once it owns the draft, the person's edit in that tab saves as usual, once, with a new request ID.
  await screen.newDraft();
  await settle();
  const edited = await fx.transport.read(jobId);
  readback('saved-after-person-edit', { revision: edited.revision, screenWrites: fx.screenWrites });
  assert.equal(edited.revision, saved.revision + 1);
  assert.equal(edited.book.draws.length, saved.book.draws.length + 1);
  assert.equal(fx.screenWrites.length, 1);
  assert.equal(requestIds.includes(fx.screenWrites[0]!.requestId), false);
  await screen.unmount();
});

test('with no background choice running, a send left by a closed page opens at once and is checked, never sent twice', async (t) => {
  const fx = profile(t);
  const jobId = 'SYN-DRAWS-OWNER-RECOVER';
  const record = await seed(fx, jobId);
  const queued = enqueue(record, { type: 'create_draft', drawId: 'interrupted-draft' }, () => `${jobId}-page-1`);
  assert.ok(queued.ok);
  const sending = markSending(queued.record, Date.now());
  const sent = sending.queue[0]!;
  // The API stored the save; the page closed before its answer, so the draft still says `sending`.
  assert.equal((await fx.transport.send({ jobId, requestId: sent.requestId, command: sent.command, baseRevision: sent.sentBaseRevision! })).ok, true);
  assert.ok(fx.storage.save(sending));
  const screen = mountScreen(t, jobId, await fx.transport.read(jobId) as never);
  await screen.render();
  await settle();
  const view = screen.view();
  readback('recovery-view', view);
  assert.deepEqual(view, { opening: false, newDraft: true, twoVersions: false });
  const stored = peekDrawsDraft(jobId, window.localStorage) as LocalDraws;
  assert.deepEqual([stored.saveState, stored.base.revision], ['synced', record.base.revision + 1]);
  // The screen resent the same request and the API replayed it: one revision, one history entry for it.
  assert.ok(fx.screenWrites.every(({ requestId }) => requestId === sent.requestId));
  const history = (call(fx.store, 'draws.history', { jobId }) as { data: Array<{ requestId: string }> }).data;
  assert.equal(history.filter(({ requestId }) => requestId === sent.requestId).length, 1);
  await screen.unmount();
});
