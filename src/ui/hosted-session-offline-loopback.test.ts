/**
 * Deterministic fail-before/pass-after regressions for mode-aware offline gating:
 * - Local loopback mode with navigator.onLine = false MUST still read Jobs list, flush Jobs/Estimate drafts,
 *   and send/retry/replay via the shared sync controller for Schedule and Draws when the local API is reachable.
 * - Hosted Cloudflare Access mode with navigator.onLine = false MUST pause list reads, flushes, and controller
 *   sends/timers, and resume cleanly when browser online status returns.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation } from '../../server/operations.ts';
import { deriveDraft, setQuantity } from '../estimate/model.ts';
import { starterTemplate } from '../estimate/templates.ts';
import type { LocalRecord, JobSnapshot } from '../jobs/revision.ts';
import { editLocal, localFromServer as localScheduleFromServer, type LocalSchedule, type ServerSchedule } from '../schedule/offline-draft.ts';
import { scheduleTemplates, startFromTemplate } from '../schedule/templates.ts';
import { operationRequestFor, resultFromOperationAnswer, stateFromReadAnswer } from '../draws/client.ts';
import { enqueue, localFromServer as localDrawsFromServer, type DrawsBase, type LocalDraws } from '../draws/offline-draft.ts';
import type { Timers } from '../offline/sync-controller.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const domWindow = new Window({ url: 'http://127.0.0.1:5197/#/', settings: { enableJavaScriptEvaluation: false } });
const domDocument = domWindow.document;

function createInMemoryIndexedDB() {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();
  let holdPutPromise: Promise<void> | null = null;
  const ensureDb = (name: string) => {
    let db = databases.get(name);
    if (!db) {
      db = new Map();
      databases.set(name, db);
    }
    return db;
  };
  return {
    databases,
    setHoldPut(promise: Promise<void> | null) {
      holdPutPromise = promise;
    },
    api: {
      open(name: string) {
        const dbMap = ensureDb(name);
        const req: {
          result?: unknown;
          error: Error | null;
          onupgradeneeded: (() => void) | null;
          onsuccess: (() => void) | null;
          onerror: (() => void) | null;
        } = { error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
        const db = {
          objectStoreNames: {
            contains: (storeName: string) => dbMap.has(storeName),
          },
          createObjectStore(storeName: string) {
            if (!dbMap.has(storeName)) dbMap.set(storeName, new Map());
          },
          transaction(storeName: string) {
            if (!dbMap.has(storeName)) dbMap.set(storeName, new Map());
            const storeMap = dbMap.get(storeName)!;
            const tx: {
              error: Error | null;
              oncomplete: (() => void) | null;
              onerror: (() => void) | null;
              onabort: (() => void) | null;
              objectStore: (name: string) => unknown;
            } = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore() {
                let pendingOps = 0;
                const finishOp = () => {
                  pendingOps -= 1;
                  if (pendingOps === 0) {
                    queueMicrotask(() => {
                      if (pendingOps === 0) tx.oncomplete?.();
                    });
                  }
                };
                return {
                  get(key: string) {
                    pendingOps += 1;
                    const r: { result?: unknown; error: Error | null; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
                      error: null,
                      onsuccess: null,
                      onerror: null,
                    };
                    queueMicrotask(() => {
                      r.result = storeMap.has(key) ? structuredClone(storeMap.get(key)) : undefined;
                      r.onsuccess?.();
                      finishOp();
                    });
                    return r;
                  },
                  getAll() {
                    pendingOps += 1;
                    const r: { result?: unknown; error: Error | null; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
                      error: null,
                      onsuccess: null,
                      onerror: null,
                    };
                    queueMicrotask(() => {
                      r.result = [...storeMap.values()].map((v) => structuredClone(v));
                      r.onsuccess?.();
                      finishOp();
                    });
                    return r;
                  },
                  put(value: unknown, key: string) {
                    pendingOps += 1;
                    const r: { result?: unknown; error: Error | null; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
                      error: null,
                      onsuccess: null,
                      onerror: null,
                    };
                    const commitWrite = () => {
                      storeMap.set(key, structuredClone(value));
                      r.result = key;
                      r.onsuccess?.();
                      finishOp();
                    };
                    if (holdPutPromise && name === 'projects-estimate-local' && storeName === 'jobs') {
                      void holdPutPromise.then(commitWrite);
                    } else {
                      queueMicrotask(commitWrite);
                    }
                    return r;
                  },
                  delete(key: string) {
                    pendingOps += 1;
                    const r: { result?: unknown; error: Error | null; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
                      error: null,
                      onsuccess: null,
                      onerror: null,
                    };
                    storeMap.delete(key);
                    queueMicrotask(() => {
                      r.onsuccess?.();
                      finishOp();
                    });
                    return r;
                  },
                };
              },
            };
            return tx;
          },
          close() {},
        };
        req.result = db;
        queueMicrotask(() => {
          req.onupgradeneeded?.();
          req.onsuccess?.();
        });
        return req;
      },
    },
  };
}

function fakeTimers() {
  let now = 10_000;
  let nextId = 1;
  const scheduled = new Map<number, { at: number; run: () => void }>();
  const timers: Timers = {
    now: () => now,
    setTimeout(run, ms) {
      const id = nextId++;
      scheduled.set(id, { at: now + ms, run });
      return id;
    },
    clearTimeout(handle) {
      scheduled.delete(handle as number);
    },
  };
  return {
    timers,
    pendingCount: () => scheduled.size,
    async runNext() {
      const entries = [...scheduled.entries()].sort((a, b) => a[1].at - b[1].at);
      if (entries.length === 0) return false;
      const [id, entry] = entries[0]!;
      scheduled.delete(id);
      now = entry.at;
      entry.run();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return true;
    },
  };
}

function setBrowserOnline(online: boolean) {
  Object.defineProperty(globalThis.navigator, 'onLine', {
    configurable: true,
    get: () => online,
  });
  Object.defineProperty(domWindow.navigator, 'onLine', {
    configurable: true,
    get: () => online,
  });
}

let vite: ViteDevServer;
let createRoot: typeof import('react-dom/client').createRoot;
let JobApp: typeof import('./JobApp.tsx').JobApp;
let hostedSession: typeof import('./hosted-session.ts');
let scheduleSync: typeof import('../schedule/sync.ts');
let drawsSync: typeof import('../draws/draft-sync.ts');
let jobSync: typeof import('../jobs/sync.ts');
let idb: ReturnType<typeof createInMemoryIndexedDB>;

before(async () => {
  domWindow.happyDOM.setViewport({ width: 1318, height: 900 });
  idb = createInMemoryIndexedDB();
  class MockBroadcastChannel {
    name: string;
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor(name: string) { this.name = name; }
    postMessage() {}
    close() {}
  }
  Object.assign(globalThis, {
    window: domWindow,
    document: domDocument,
    location: domWindow.location,
    localStorage: domWindow.localStorage,
    sessionStorage: domWindow.sessionStorage,
    indexedDB: idb.api,
    BroadcastChannel: MockBroadcastChannel,
    IS_REACT_ACT_ENVIRONMENT: true,
    MutationObserver: domWindow.MutationObserver,
    ResizeObserver: domWindow.ResizeObserver,
    HTMLElement: domWindow.HTMLElement,
    Event: domWindow.Event,
    requestAnimationFrame: domWindow.requestAnimationFrame.bind(domWindow),
    cancelAnimationFrame: domWindow.cancelAnimationFrame.bind(domWindow),
    getComputedStyle: domWindow.getComputedStyle.bind(domWindow),
    matchMedia: domWindow.matchMedia.bind(domWindow),
    CSS: { escape: (value: string) => value.replace(/([^\w-])/g, '\\$1') },
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: domWindow.navigator,
  });
  (domWindow as unknown as { DilliGrid?: unknown }).DilliGrid = {
    version: 'test',
    create(doc: Document, options: { host?: HTMLElement }) {
      const host = options.host ?? doc.querySelector('[data-grid-host]');
      return {
        async mount(beforeReady?: Promise<unknown>) { await beforeReady; return true; },
        async render(sections: Record<string, Array<{ key: string; className: string; nodes: Record<string, HTMLElement[]> }>>) {
          if (!host) return false;
          host.replaceChildren();
          for (const row of sections.rows ?? []) {
            const rowEl = doc.createElement('div');
            rowEl.className = `tabulator-row ${row.className}`;
            rowEl.dataset.rowKey = row.key;
            for (const cellNodes of Object.values(row.nodes)) {
              for (const node of cellNodes) rowEl.append(node);
            }
            host.append(rowEl);
          }
          return true;
        },
        destroy() { host?.replaceChildren(); },
      };
    },
  };
  ({ createRoot } = await import('react-dom/client'));
  vite = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  hostedSession = await vite.ssrLoadModule('/src/ui/hosted-session.ts') as typeof import('./hosted-session.ts');
  scheduleSync = await vite.ssrLoadModule('/src/schedule/sync.ts') as typeof import('../schedule/sync.ts');
  drawsSync = await vite.ssrLoadModule('/src/draws/draft-sync.ts') as typeof import('../draws/draft-sync.ts');
  jobSync = await vite.ssrLoadModule('/src/jobs/sync.ts') as typeof import('../jobs/sync.ts');
  ({ JobApp } = await vite.ssrLoadModule('/src/ui/JobApp.tsx') as typeof import('./JobApp.tsx'));
});

after(async () => {
  setBrowserOnline(true);
  await vite?.close();
  await domWindow.happyDOM.close();
});

async function waitFor(check: () => boolean, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }
}

for (const overlap of [
  'newer failure', 'older list', 'older Access denial', 'older forbidden', 'hidden return',
  'older refusal after newer failure', 'older list after newer refusal', 'older refusal after newer list',
  'older refusal before newer list', 'older refusal before newer failure', 'older list before newer refusal',
] as const) {
  test(`the open Job gets its saved Stage after first save with overlapping reads (${overlap})`, async (t) => {
    hostedSession.resetHostedSessionForTests();
    jobSync.resetSyncForTests();
    idb.databases.clear();
    domWindow.localStorage.clear();
    setBrowserOnline(true);
    const jobId = 'SYN-FIRST-SAVE';
    const hash = `#/job/${jobId}`;
    domWindow.location.hash = hash;
    hostedSession.applyHostedSessionProbe(
      { status: 'open', mode: 'cloudflare_access', email: 'owner@synthetic.example', workspaceId: 'ws-first-save' },
      domWindow.location.origin, domWindow.localStorage,
    );
    const snapshot: JobSnapshot = {
      jobId, customerName: 'Synthetic Alder', customerPhone: '555-0136',
      siteLabel: '36 Imaginary Way', templateId: starterTemplate.id, draft: null, documents: [],
    };
    await jobSync.persistRecord({
      snapshot, baseRevision: null, pending: null, conflict: null, tabNotice: null,
      saveState: 'local', documentSync: {}, documentLocal: {}, pinnedPreview: null,
      localRevision: 1, stored: false, browserSaveError: false, writerId: 'tab-first-save',
    });
    const json = (body: unknown, status = 200) => Response.json(body, { status });
    const list = (jobs: unknown[]) => json({ ok: true, result: { jobs } });
    const reads: Array<(response: Response) => void> = [];
    const writes: string[] = [];
    let saved = false;
    t.mock.method(globalThis, 'fetch', (async (input, init) => {
      const url = String(input);
      if (url === '/api/operations/job.list') {
        return new Promise<Response>((resolve) => reads.push(resolve));
      }
      if (init?.method === 'POST' && url.startsWith('/api/jobs')) {
        writes.push(url);
        if (writes.length === 1) return json({ error: 'create_refused' }, 422);
        saved = true;
        return json({ revision: 1, snapshot });
      }
      if (url === `/api/jobs/${jobId}` && saved) return json({ revision: 1, snapshot });
      return json({ error: 'unknown_job' }, 404);
    }) as typeof fetch);
    const status = await vite.ssrLoadModule('/src/shell/status.ts') as typeof import('../shell/status.ts');
    const footer = () => status.statusItems().find(({ key }) => key === 'estimate');
    const container = domDocument.createElement('div');
    domDocument.body.append(container);
    const mounted = createRoot(container as unknown as HTMLElement);
    t.after(async () => {
      await act(async () => { mounted.unmount(); });
      for (const answer of reads) answer(list([]));
      container.remove();
      hostedSession.resetHostedSessionForTests();
      jobSync.resetSyncForTests();
    });
    const stage = () => container.querySelector('nav[aria-label="Job facts"] a')?.textContent;
    const answer = async (index: number, response: Response) => {
      await waitFor(() => reads.length > index);
      assert.ok(reads[index], `saved-list read ${index + 1} started`);
      await act(async () => { reads[index]!(response); });
    };
    const focus = () => act(async () => { domWindow.dispatchEvent(new domWindow.Event('focus')); });
    let visibility: DocumentVisibilityState = 'visible';
    t.mock.getter(domDocument, 'visibilityState', () => visibility);
    const show = (next: DocumentVisibilityState) => act(async () => {
      visibility = next;
      domDocument.dispatchEvent(new domWindow.Event('visibilitychange'));
    });

    await act(async () => { mounted.render(createElement(JobApp)); });
    await answer(0, list([]));
    await waitFor(() => footer()?.state === 'offline');
    assert.match(footer()?.detail ?? '', /local API rejected the save/);
    assert.match(stage() ?? '', /Stage\s*Prospect/);
    assert.deepEqual(writes, ['/api/jobs'], 'the refused create left only the local Job');
    assert.equal(reads.length, 1, 'a refusal does not start a first-save read');

    const preSaveOverlap = overlap === 'older list' || overlap === 'older Access denial'
      || overlap === 'older forbidden' || overlap === 'hidden return';
    if (preSaveOverlap) {
      await focus();
      assert.equal(reads.length, 2, 'a pre-save list read is still waiting');
    }
    if (overlap === 'hidden return') await show('hidden');
    const retry = footer()?.action;
    assert.equal(retry?.label, 'Try the local API again');
    await act(async () => { retry!.run(); });
    const postSave = preSaveOverlap ? 2 : 1;
    if (overlap === 'hidden return') {
      await waitFor(() => footer()?.state === 'synced' && /Stage\s*Unavailable/.test(stage() ?? ''));
      assert.equal(footer()?.state, 'synced', 'the first save settled while hidden');
      assert.match(stage() ?? '', /Stage\s*Unavailable/);
      assert.equal(reads.length, 2, 'the hidden Job still has only its pre-save reads');
      await show('visible');
      assert.equal(reads.length, 3, 'returning starts the post-save read before the old read answers');
    }
    await waitFor(() => reads.length > postSave);
    assert.equal(reads.length, postSave + 1, 'first save requests the catalog on the same route');
    assert.match(stage() ?? '', /Stage\s*Unavailable/, 'the saved Stage awaits the authoritative catalog');
    const savedList = () => list([{ ...snapshot, stage: 'prospect' }]);
    const unavailable = () => json({ error: 'unavailable' }, 502);
    const unauthorized = () => json({ error: 'unauthorized' }, 401);
    const forbidden = () => json({ error: 'forbidden' }, 403);
    if (!preSaveOverlap) await focus();

    if (overlap === 'older refusal after newer failure') {
      await answer(postSave + 1, unavailable());
      assert.equal(hostedSession.isHostedSessionActive(), true);
      await answer(postSave, unauthorized());
      assert.equal(hostedSession.getHostedRuntimeStatus().kind, 'auth_required');
      assert.match(stage() ?? '', /Stage\s*Unavailable/);
    } else if (overlap === 'older refusal before newer failure') {
      await answer(postSave, unauthorized());
      assert.equal(hostedSession.isHostedSessionActive(), true, 'a newer read can still resolve the overlap');
      await answer(postSave + 1, unavailable());
      assert.equal(hostedSession.getHostedRuntimeStatus().kind, 'auth_required');
      assert.match(stage() ?? '', /Stage\s*Unavailable/);
    } else if (overlap === 'older list after newer refusal') {
      await answer(postSave + 1, forbidden());
      assert.equal(hostedSession.getHostedRuntimeStatus().kind, 'forbidden');
      await answer(postSave, savedList());
      assert.match(stage() ?? '', /Stage\s*Unavailable/, 'an older success cannot replace the last good list after a refusal');
    } else if (overlap === 'older list before newer refusal') {
      await answer(postSave, savedList());
      assert.match(stage() ?? '', /Stage\s*Unavailable/, 'the list waits for the newer catalog read');
      await answer(postSave + 1, forbidden());
      assert.equal(hostedSession.getHostedRuntimeStatus().kind, 'forbidden');
      assert.match(stage() ?? '', /Stage\s*Unavailable/, 'the refusal leaves the last trusted list in place');
    } else {
      if (overlap === 'newer failure') await answer(postSave + 1, unavailable());
      if (overlap === 'older refusal after newer list') {
        await answer(postSave + 1, savedList());
        await answer(postSave, forbidden());
      } else if (overlap === 'older refusal before newer list') {
        await answer(postSave, unauthorized());
        assert.equal(hostedSession.isHostedSessionActive(), true, 'the older refusal does not pause the session while the newer read is pending');
        await answer(postSave + 1, savedList());
      } else {
        await answer(postSave, savedList());
      }
      assert.match(stage() ?? '', /Stage\s*Prospect/, 'a successful post-save catalog read survives the overlap');

      if (overlap === 'older list' || overlap === 'hidden return') await answer(1, list([]));
      if (overlap === 'older Access denial') await answer(1, unauthorized());
      if (overlap === 'older forbidden') await answer(1, forbidden());
      assert.match(stage() ?? '', /Stage\s*Prospect/);
      assert.equal(hostedSession.isHostedSessionActive(), true, 'superseded responses leave the current session active');

      await focus();
      const accessDenial = overlap === 'older Access denial';
      await answer(3, accessDenial ? unauthorized() : forbidden());
      assert.equal(hostedSession.getHostedRuntimeStatus().kind, accessDenial ? 'auth_required' : 'forbidden');
      assert.match(stage() ?? '', /Stage\s*Prospect/, 'the refusal leaves the last good list in place');
    }
    assert.equal(domWindow.location.hash, hash);
    assert.deepEqual(writes, ['/api/jobs', '/api/jobs'], 'the list refresh adds no business writes');
  });
}

test('local loopback mode with navigator.onLine=false keeps Jobs list reads, Jobs/Estimate flushes, and Schedule/Draws controllers running', async (t) => {
  hostedSession.resetHostedSessionForTests();
  jobSync.resetSyncForTests();
  idb.databases.clear();
  domWindow.localStorage.clear();
  domWindow.location.hash = '#/';
  setBrowserOnline(false);

  // Confirm runtime is active in local loopback mode.
  const localProbe = await hostedSession.probeHostedSession(
    async () => new Response(JSON.stringify({ error: 'unknown_route' }), { status: 404 }),
    domWindow.localStorage,
    'http://127.0.0.1:5197',
  );
  hostedSession.applyHostedSessionProbe(localProbe, 'http://127.0.0.1:5197', domWindow.localStorage);
  assert.deepEqual(hostedSession.getHostedRuntimeStatus(), { kind: 'active', mode: 'local', identity: null });

  const jobId = 'SYN-LOC-OFF-1';
  const baseDraft = deriveDraft(starterTemplate, jobId);
  const editedDraft = setQuantity(baseDraft, baseDraft.lines[0]!.lineId, 7);
  const pendingSnap: JobSnapshot = {
    jobId,
    customerName: 'Loopback Local Customer',
    customerPhone: '555-0144',
    siteLabel: '44 Loopback Ave',
    templateId: starterTemplate.id,
    draft: editedDraft,
    documents: [],
  };
  const pendingRecord: LocalRecord = {
    snapshot: pendingSnap,
    baseRevision: 1,
    pending: { opId: 'op-local-offline-1', snapshot: pendingSnap, submitted: false },
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 2,
    stored: true,
    browserSaveError: false,
    writerId: 'tab-local',
  };
  await jobSync.persistRecord(pendingRecord);

  let jobsListCalls = 0;
  let draftFlushCalls = 0;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === '/api/operations/job.list' && init?.method === 'POST') {
      jobsListCalls += 1;
      return new Response(JSON.stringify({
        ok: true,
        operation: 'job.list',
        result: {
          jobs: [{ jobId, customerName: 'Loopback Local Customer', siteLabel: '44 Loopback Ave', stage: 'prospect' }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === `/api/jobs/${jobId}/draft` && init?.method === 'POST') {
      draftFlushCalls += 1;
      const body = JSON.parse(String(init.body)) as { opId: string; baseRevision: number };
      return new Response(JSON.stringify({
        status: 'accepted',
        opId: body.opId,
        baseRevision: body.baseRevision,
        revision: 2,
        contentHash: 'hash-local-2',
        stable: true,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } });
  };
  t.mock.method(globalThis, 'fetch', mockFetch);

  const container = domDocument.createElement('div');
  domDocument.body.append(container);
  const rootEl = createRoot(container as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => { rootEl.unmount(); });
    container.remove();
    setBrowserOnline(true);
    hostedSession.resetHostedSessionForTests();
    jobSync.resetSyncForTests();
  });

  await act(async () => {
    rootEl.render(createElement(JobApp));
  });

  await waitFor(() => jobsListCalls >= 1 && draftFlushCalls >= 1, 1500);
  assert.equal(hostedSession.isHostedAwaitingConnection(), false, 'local loopback never reports a hosted connection wait');
  assert.ok(jobsListCalls >= 1, 'Jobs list read must not be suppressed in local mode when navigator.onLine === false');
  assert.ok(draftFlushCalls >= 1, 'Jobs/Estimate draft flush must not be suppressed in local mode when navigator.onLine === false');

  // Schedule shared-controller caller in local mode with navigator.onLine = false:
  // 1) kick() sends immediately when local API is reachable.
  // 2) actual transport error / unknown outcome schedules retry timer and replays idempotently.
  const schedBaseDoc = startFromTemplate(scheduleTemplates[0]!, jobId, '2027-05-01');
  let schedServer: ServerSchedule = { revision: 1, document: structuredClone(schedBaseDoc), history: [] };
  let schedDropOnce = true;
  let schedSaveCalls = 0;
  let schedCurrent: LocalSchedule = editLocal(
    localScheduleFromServer(jobId, { revision: 1, document: schedBaseDoc }),
    { kind: 'setDuration', taskId: 'slab', durationDays: 5 },
    () => 'sched-local-offline-1',
  );
  const schedClock = fakeTimers();
  const schedController = scheduleSync.createScheduleSyncController(
    { get: () => schedCurrent, set: (next) => { schedCurrent = next; } },
    {
      async save(req) {
        schedSaveCalls += 1;
        const already = schedServer.history.find((h) => h.requestId === req.requestId);
        if (already) return { kind: 'accepted', requestId: req.requestId, revision: already.revision, schedule: schedServer.document };
        schedServer = {
          revision: schedServer.revision + 1,
          document: structuredClone(req.schedule),
          history: [...schedServer.history, { requestId: req.requestId, revision: schedServer.revision + 1 }],
        };
        if (schedDropOnce) {
          schedDropOnce = false;
          throw new TypeError('Simulated transient local reply drop');
        }
        return { kind: 'accepted', requestId: req.requestId, revision: schedServer.revision, schedule: schedServer.document };
      },
      async read() {
        return structuredClone(schedServer);
      },
    },
    { timers: schedClock.timers },
  );
  t.after(() => schedController.dispose());

  schedController.kick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(schedSaveCalls, 1, 'Schedule controller kick() must send in local mode even when navigator.onLine === false');
  assert.equal(schedCurrent.saveState, 'uncertain');
  assert.equal(schedController.retryPending(), true, 'Schedule controller must schedule backoff retry after unknown outcome in local mode');
  await schedClock.runNext();
  assert.equal(schedCurrent.saveState, 'synced', 'Schedule controller retry must reconcile uncertain reply idempotently');
  assert.equal(schedCurrent.baseRevision, 2);
  assert.equal(schedSaveCalls, 1, 'Idempotent reconciliation must not duplicate committed schedule save');

  // Draws shared-controller caller in local mode with navigator.onLine = false:
  // 1) kick() sends immediately when local API is reachable.
  // 2) actual transport error / unknown outcome schedules retry timer and replays idempotently.
  const drawDir = mkdtempSync(join(tmpdir(), 'local-offline-draws-'));
  t.after(() => rmSync(drawDir, { recursive: true, force: true }));
  const drawStore = createJobStore(drawDir);
  const drawActor = { kind: 'person' } as const;
  const runOp = (name: string, input: Record<string, unknown>) => {
    const res = runOperation(drawStore, name, { jobId, ...input }, drawActor);
    if (!res.ok) assert.fail(`${name}: ${res.error.code}: ${res.error.message}`);
    return res.result as Record<string, unknown>;
  };
  runOp('job.create', { customerName: 'Loopback Local Customer', siteLabel: '44 Loopback Ave' });
  const estStart = runOp('estimate.start', { baseRevision: 1, requestId: 'd-est-1' }) as { revision: number };
  const estQty = runOp('estimate.set_quantity', { baseRevision: estStart.revision, requestId: 'd-est-2', lineId: 'exterior-doors', quantity: 3 }) as { revision: number };
  runOp('estimate.set_tax_rate', { baseRevision: estQty.revision, requestId: 'd-est-3', taxRateBps: 0 });
  runOp('estimate.accept', { requestId: 'd-acc-1', contingencyCents: 50_000 });
  runOp('draws.create_draft', { baseRevision: 1, requestId: 'd-draft-1', drawId: 'draw-1' });
  const readDrawsBase = (): DrawsBase => {
    const answer = runOperation(drawStore, 'draws.get_book', { jobId }, drawActor);
    const state = stateFromReadAnswer(answer as Parameters<typeof stateFromReadAnswer>[0]);
    if (!state || state.revision === null) assert.fail('Expected draws book state');
    return { book: state.book, revision: state.revision, invoices: state.invoices ?? {}, ownerItemDays: state.ownerItemDays };
  };
  const drawsBase = readDrawsBase();
  const initialRevision = drawsBase.revision;
  const queuedDraw = enqueue(
    localDrawsFromServer(jobId, drawsBase),
    { type: 'set_line_amount', drawId: 'draw-1', lineId: 'exterior-doors', currentCents: 15_000 },
    () => 'draw-local-offline-1',
  );
  assert.equal(queuedDraw.ok, true);
  let drawsCurrent: LocalDraws = queuedDraw.record;
  let drawsDropOnce = true;
  let drawsSendCalls = 0;
  const drawsClock = fakeTimers();
  const drawsController = drawsSync.createDrawsSyncController(
    jobId,
    { get: () => drawsCurrent, set: (next) => { drawsCurrent = next; } },
    {
      async read() {
        return readDrawsBase();
      },
      async history() {
        const res = runOp('draws.history', {}) as { data: Array<{ requestId: string; revision: number }> };
        return res.data;
      },
      async send(req) {
        drawsSendCalls += 1;
        const { name, input } = operationRequestFor(req.jobId, req);
        const answer = runOperation(drawStore, name, input, drawActor);
        if (drawsDropOnce) {
          drawsDropOnce = false;
          throw new TypeError('Simulated transient local reply drop');
        }
        return resultFromOperationAnswer(answer as Parameters<typeof resultFromOperationAnswer>[0]);
      },
    },
    { timers: drawsClock.timers },
  );
  t.after(() => drawsController.dispose());

  drawsController.kick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(drawsSendCalls, 1, 'Draws controller kick() must send in local mode even when navigator.onLine === false');
  assert.equal(drawsCurrent.saveState, 'uncertain');
  assert.equal(drawsController.retryPending(), true, 'Draws controller must schedule backoff retry after unknown outcome in local mode');
  await drawsClock.runNext();
  assert.equal(drawsCurrent.saveState, 'synced', 'Draws controller retry must replay uncertain edit idempotently');
  assert.equal(drawsCurrent.base.revision, initialRevision + 1);
  assert.equal(readDrawsBase().revision, initialRevision + 1, 'Exact replay must not create duplicate revision');
});

test('hosted Cloudflare Access mode control: navigator.onLine=false pauses list reads, Estimate flushes, and Schedule/Draws controllers, and resumes on online', async (t) => {
  hostedSession.resetHostedSessionForTests();
  jobSync.resetSyncForTests();
  idb.databases.clear();
  domWindow.localStorage.clear();
  domWindow.location.hash = '#/';
  setBrowserOnline(false);

  // Set runtime to active hosted Cloudflare Access mode.
  hostedSession.applyHostedSessionProbe(
    { status: 'open', mode: 'cloudflare_access', email: 'owner@synthetic.example', workspaceId: 'ws-hosted-ctrl' },
    'http://127.0.0.1:5197',
    domWindow.localStorage,
  );
  assert.equal(hostedSession.getHostedRuntimeStatus().kind, 'active');

  const jobId = 'SYN-HOSTED-OFF-1';
  const baseDraft = deriveDraft(starterTemplate, jobId);
  const editedDraft = setQuantity(baseDraft, baseDraft.lines[0]!.lineId, 9);
  const pendingSnap: JobSnapshot = {
    jobId,
    customerName: 'Hosted Offline Customer',
    customerPhone: '555-0155',
    siteLabel: '55 Cloud St',
    templateId: starterTemplate.id,
    draft: editedDraft,
    documents: [],
  };
  await jobSync.persistRecord({
    snapshot: pendingSnap,
    baseRevision: 1,
    pending: { opId: 'op-hosted-offline-1', snapshot: pendingSnap, submitted: false },
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 2,
    stored: true,
    browserSaveError: false,
    writerId: 'tab-hosted',
  });

  let jobsListCalls = 0;
  let draftFlushCalls = 0;
  t.mock.method(globalThis, 'fetch', (async (input, init) => {
    const url = String(input);
    if (url === '/api/operations/job.list' && init?.method === 'POST') {
      jobsListCalls += 1;
      return new Response(JSON.stringify({ ok: true, operation: 'job.list', result: { jobs: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === `/api/jobs/${jobId}/draft` && init?.method === 'POST') {
      draftFlushCalls += 1;
      const body = JSON.parse(String(init.body)) as { opId: string; baseRevision: number };
      return new Response(JSON.stringify({
        status: 'accepted',
        opId: body.opId,
        baseRevision: body.baseRevision,
        revision: 2,
        contentHash: 'hash-hosted-2',
        stable: true,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch);

  const container = domDocument.createElement('div');
  domDocument.body.append(container);
  const rootEl = createRoot(container as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => { rootEl.unmount(); });
    container.remove();
    setBrowserOnline(true);
    hostedSession.resetHostedSessionForTests();
    jobSync.resetSyncForTests();
  });

  await act(async () => {
    rootEl.render(createElement(JobApp));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
  assert.equal(jobsListCalls, 0, 'Hosted mode must suppress Jobs list reads while navigator.onLine === false');
  assert.equal(draftFlushCalls, 0, 'Hosted mode must suppress Estimate draft flushes while navigator.onLine === false');

  // Shared controller in hosted mode with navigator.onLine = false suppresses kick and timers.
  const schedDoc = startFromTemplate(scheduleTemplates[0]!, jobId, '2027-05-01');
  let schedCurrent: LocalSchedule = editLocal(
    localScheduleFromServer(jobId, { revision: 1, document: schedDoc }),
    { kind: 'setDuration', taskId: 'slab', durationDays: 6 },
    () => 'sched-hosted-offline-1',
  );
  let schedCalls = 0;
  const schedClock = fakeTimers();
  const schedController = scheduleSync.createScheduleSyncController(
    { get: () => schedCurrent, set: (next) => { schedCurrent = next; } },
    {
      async save(req) {
        schedCalls += 1;
        return { kind: 'accepted', requestId: req.requestId, revision: 2, schedule: req.schedule };
      },
      async read() { return { revision: 1, document: schedDoc, history: [] }; },
    },
    { timers: schedClock.timers },
  );
  t.after(() => schedController.dispose());
  schedController.kick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(schedCalls, 0, 'Hosted mode Schedule controller must not send while navigator.onLine === false');
  assert.equal(schedClock.pendingCount(), 0, 'Hosted mode Schedule controller must not schedule timers while offline');

  // Draws shared-controller caller in hosted mode with navigator.onLine = false suppresses kick and timers.
  const drawDir = mkdtempSync(join(tmpdir(), 'hosted-offline-draws-'));
  t.after(() => rmSync(drawDir, { recursive: true, force: true }));
  const drawStore = createJobStore(drawDir);
  const drawActor = { kind: 'person' } as const;
  const runHostedDrawOp = (name: string, input: Record<string, unknown>) => {
    const res = runOperation(drawStore, name, { jobId, ...input }, drawActor);
    if (!res.ok) assert.fail(`${name}: ${res.error.code}: ${res.error.message}`);
    return res.result as Record<string, unknown>;
  };
  runHostedDrawOp('job.create', { customerName: 'Hosted Offline Customer', siteLabel: '55 Cloud St' });
  const estStart = runHostedDrawOp('estimate.start', { baseRevision: 1, requestId: 'hd-est-1' }) as { revision: number };
  const estQty = runHostedDrawOp('estimate.set_quantity', { baseRevision: estStart.revision, requestId: 'hd-est-2', lineId: 'exterior-doors', quantity: 3 }) as { revision: number };
  runHostedDrawOp('estimate.set_tax_rate', { baseRevision: estQty.revision, requestId: 'hd-est-3', taxRateBps: 0 });
  runHostedDrawOp('estimate.accept', { requestId: 'hd-acc-1', contingencyCents: 50_000 });
  runHostedDrawOp('draws.create_draft', { baseRevision: 1, requestId: 'hd-draft-1', drawId: 'draw-1' });
  const readHostedDrawsBase = (): DrawsBase => {
    const answer = runOperation(drawStore, 'draws.get_book', { jobId }, drawActor);
    const state = stateFromReadAnswer(answer as Parameters<typeof stateFromReadAnswer>[0]);
    if (!state || state.revision === null) assert.fail('Expected hosted draws book state');
    return { book: state.book, revision: state.revision, invoices: state.invoices ?? {}, ownerItemDays: state.ownerItemDays };
  };
  const queuedHostedDraw = enqueue(
    localDrawsFromServer(jobId, readHostedDrawsBase()),
    { type: 'set_line_amount', drawId: 'draw-1', lineId: 'exterior-doors', currentCents: 12_000 },
    () => 'draw-hosted-offline-1',
  );
  assert.equal(queuedHostedDraw.ok, true);
  let drawsCurrent: LocalDraws = queuedHostedDraw.record;
  let drawsCalls = 0;
  const drawsClock = fakeTimers();
  const drawsController = drawsSync.createDrawsSyncController(
    jobId,
    { get: () => drawsCurrent, set: (next) => { drawsCurrent = next; } },
    {
      async read() { return readHostedDrawsBase(); },
      async history() { return []; },
      async send(req) {
        drawsCalls += 1;
        const { name, input } = operationRequestFor(req.jobId, req);
        return resultFromOperationAnswer(runOperation(drawStore, name, input, drawActor) as Parameters<typeof resultFromOperationAnswer>[0]);
      },
    },
    { timers: drawsClock.timers },
  );
  t.after(() => drawsController.dispose());
  drawsController.kick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(drawsCalls, 0, 'Hosted mode Draws controller must not send while navigator.onLine === false');
  assert.equal(drawsClock.pendingCount(), 0, 'Hosted mode Draws controller must not schedule timers while offline');

  // Come back online -> hosted list read, Estimate draft flush, Schedule controller, and Draws controller all resume!
  setBrowserOnline(true);
  await act(async () => {
    domWindow.dispatchEvent(new domWindow.Event('online'));
  });
  await waitFor(() => jobsListCalls >= 1 && draftFlushCalls >= 1, 1500);
  assert.ok(jobsListCalls >= 1, 'Hosted Jobs list read must resume on online');
  assert.ok(draftFlushCalls >= 1, 'Hosted Estimate draft flush must resume on online');

  schedController.kick();
  drawsController.kick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(schedCalls, 1, 'Hosted Schedule controller must resume once browser is back online');
  assert.equal(schedCurrent.saveState, 'synced');
  assert.equal(drawsCalls, 1, 'Hosted Draws controller must resume once browser is back online');
  assert.equal(drawsCurrent.saveState, 'synced');
});

test('hosted estimate footer follows the browser connection and says Saving only while the stored draft is being sent', async (t) => {
  hostedSession.resetHostedSessionForTests();
  jobSync.resetSyncForTests();
  idb.databases.clear();
  domWindow.localStorage.clear();
  const jobId = 'SYN-HOSTED-WAIT-1';
  domWindow.location.hash = `#/job/${jobId}/estimate`;
  setBrowserOnline(false);
  hostedSession.applyHostedSessionProbe(
    { status: 'open', mode: 'cloudflare_access', email: 'owner@synthetic.example', workspaceId: 'ws-hosted-wait' },
    'http://127.0.0.1:5197',
    domWindow.localStorage,
  );

  const baseDraft = deriveDraft(starterTemplate, jobId);
  const baseSnap: JobSnapshot = {
    jobId,
    customerName: 'Hosted Waiting Customer',
    customerPhone: '555-0166',
    siteLabel: '66 Synthetic Rd',
    templateId: starterTemplate.id,
    draft: baseDraft,
    documents: [],
  };
  const pendingSnap: JobSnapshot = { ...baseSnap, draft: setQuantity(baseDraft, baseDraft.lines[0]!.lineId, 4) };
  await jobSync.persistRecord({
    snapshot: pendingSnap,
    baseRevision: 1,
    pending: { opId: 'op-hosted-wait-1', snapshot: pendingSnap, submitted: false },
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 2,
    stored: true,
    browserSaveError: false,
    writerId: 'tab-wait',
  });

  const sent: string[] = [];
  let acknowledge = () => {};
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  t.mock.method(globalThis, 'fetch', (async (input, init) => {
    const url = String(input);
    if (url === `/api/jobs/${jobId}/draft` && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { opId: string; baseRevision: number };
      sent.push(body.opId);
      await new Promise<void>((resolve) => { acknowledge = resolve; });
      return json({ status: 'accepted', opId: body.opId, baseRevision: body.baseRevision, revision: 2, contentHash: 'hash-wait-2', stable: true });
    }
    if (url === `/api/jobs/${jobId}`) return json({ revision: 1, snapshot: baseSnap });
    return json({ error: 'not_found' }, 404);
  }) as typeof fetch);

  const status = await vite.ssrLoadModule('/src/shell/status.ts') as typeof import('../shell/status.ts');
  const footer = () => status.statusItems().find((item) => item.key === 'estimate');
  const short = () => footer()?.short ?? '';
  const setConnection = async (online: boolean) => {
    setBrowserOnline(online);
    await act(async () => {
      domWindow.dispatchEvent(new domWindow.Event(online ? 'online' : 'offline'));
    });
  };

  const container = domDocument.createElement('div');
  domDocument.body.append(container);
  const rootEl = createRoot(container as unknown as HTMLElement);
  t.after(async () => {
    acknowledge();
    await act(async () => { rootEl.unmount(); });
    container.remove();
    setBrowserOnline(true);
    hostedSession.resetHostedSessionForTests();
    jobSync.resetSyncForTests();
  });
  await act(async () => { rootEl.render(createElement(JobApp)); });

  await waitFor(() => short().endsWith('Waiting to send'));
  assert.match(short(), /Waiting to send$/);
  assert.match(footer()!.detail, /Saved in this browser\. Waiting for a connection to sync your changes\.$/);
  assert.deepEqual(sent, [], 'nothing is sent while the browser is offline');

  await setConnection(true);
  await waitFor(() => sent.length === 1);
  assert.deepEqual(sent, ['op-hosted-wait-1'], 'the stored change is replayed under its own id');
  assert.match(short(), /Saving$/, 'a send without an answer yet is saving');

  await setConnection(false);
  assert.match(short(), /Waiting to send$/, 'losing the connection updates the footer without another edit');
  await setConnection(true);
  assert.match(short(), /Saving$/);

  await act(async () => { acknowledge(); });
  await waitFor(() => short().endsWith('Saved'));
  assert.match(short(), /Saved$/);
  assert.equal(sent.length, 1);
});

test('Needs proof #2: holding a pending IndexedDB job write beyond re-entry grace period blocks navigation and preserves the edit', async (t) => {
  hostedSession.resetHostedSessionForTests();
  jobSync.resetSyncForTests();
  idb.databases.clear();
  domWindow.localStorage.clear();
  domWindow.sessionStorage.clear();
  setBrowserOnline(true);

  const origin = 'http://127.0.0.1:5197';
  hostedSession.applyHostedSessionProbe(
    { status: 'open', mode: 'cloudflare_access', email: 'owner@synthetic.example', workspaceId: 'ws-idb-hold' },
    origin,
    domWindow.localStorage,
  );
  hostedSession.reportHostedSessionExpired({ source: 'unauthorized' });

  const jobId = 'SYN-IDB-HOLD-1';
  const baseDraft = deriveDraft(starterTemplate, jobId);
  const initialSnap: JobSnapshot = {
    jobId,
    customerName: 'Initial Customer',
    customerPhone: '555-0188',
    siteLabel: '88 Hold St',
    templateId: starterTemplate.id,
    draft: baseDraft,
    documents: [],
  };
  const savedInitial = await jobSync.persistRecord({
    snapshot: initialSnap,
    baseRevision: 1,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'synced',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 1,
    stored: true,
    browserSaveError: false,
    writerId: 'tab-idb',
  });
  assert.equal(savedInitial.stored, true);

  // Verify JobApp's beforeunload guard also prevents accidental manual reload while an IndexedDB write is in flight (!stored).
  domWindow.location.hash = `#/job/${jobId}`;
  const container = domDocument.createElement('div');
  domDocument.body.append(container);
  const rootEl = createRoot(container as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => { rootEl.unmount(); });
    container.remove();
  });
  await act(async () => {
    rootEl.render(createElement(JobApp));
  });
  await waitFor(() => Boolean(container.querySelector('input')), 1500);

  // Hold the next IndexedDB write beyond the re-entry grace period (80ms > 40ms timeout).
  let releasePut!: () => void;
  idb.setHoldPut(new Promise<void>((resolve) => { releasePut = resolve; }));
  t.after(() => {
    idb.setHoldPut(null);
    hostedSession.resetHostedSessionForTests();
    jobSync.resetSyncForTests();
  });

  // Trigger a real JobPage customerName edit while IndexedDB put is held -> record.stored becomes false in memory.
  const customerInput = container.querySelector('input') as HTMLInputElement | null;
  assert.ok(customerInput, 'Expected JobPage customer input');
  const nativeSetter = Object.getOwnPropertyDescriptor(domWindow.HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    nativeSetter?.call(customerInput, 'Held Slow IDB Edit');
    customerInput.dispatchEvent(new domWindow.Event('input', { bubbles: true }) as unknown as Event);
  });

  // 1) Manual page unload/reload triggers beforeunload guard while write is still in flight.
  const beforeUnloadWhileHeld = new domWindow.Event('beforeunload', { cancelable: true });
  domWindow.dispatchEvent(beforeUnloadWhileHeld);
  assert.equal(beforeUnloadWhileHeld.defaultPrevented, true, 'beforeunload must guard against losing an in-flight IndexedDB edit (!stored)');

  // 2) Clicking Sign in with Cloudflare Access (reenterHostedAccess) holds navigation past the grace timeout.
  let navigatedUrl: string | null = null;
  const loc = {
    origin,
    pathname: '/',
    search: '',
    hash: `#/job/${jobId}`,
    reload: () => { throw new Error('must not reload while IndexedDB write is pending'); },
  };
  let navigatedWhileHeld = true;
  await act(async () => {
    navigatedWhileHeld = await hostedSession.reenterHostedAccess({
      location: loc,
      sessionStorage: domWindow.sessionStorage,
      persistTimeoutMs: 40,
      navigate: (url) => { navigatedUrl = url; },
    });
  });
  assert.equal(navigatedWhileHeld, false, 'reenterHostedAccess must hold navigation while IndexedDB write exceeds grace period');
  assert.equal(navigatedUrl, null, 'must not navigate away while IndexedDB write is still in flight');

  // Verify the slow write has not yet landed, then release it and verify it completes durably.
  const jobsStore = idb.databases.get('projects-estimate-local')?.get('jobs');
  assert.equal((jobsStore?.get(jobId) as LocalRecord | undefined)?.snapshot.customerName, 'Initial Customer');

  await act(async () => {
    releasePut();
    idb.setHoldPut(null);
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  await waitFor(() => (jobsStore?.get(jobId) as LocalRecord | undefined)?.snapshot.customerName === 'Held Slow IDB Edit', 1000);
  assert.equal((jobsStore?.get(jobId) as LocalRecord | undefined)?.snapshot.customerName, 'Held Slow IDB Edit');

  // Once stored, beforeunload no longer blocks and re-entry navigates safely on the same origin.
  const beforeUnloadAfterStored = new domWindow.Event('beforeunload', { cancelable: true });
  domWindow.dispatchEvent(beforeUnloadAfterStored);
  assert.equal(beforeUnloadAfterStored.defaultPrevented, false, 'beforeunload must not spuriously block once IndexedDB write is stored');

  let navigatedAfterPersist = false;
  await act(async () => {
    navigatedAfterPersist = await hostedSession.reenterHostedAccess({
      location: loc,
      sessionStorage: domWindow.sessionStorage,
      persistTimeoutMs: 40,
      navigate: (url) => { navigatedUrl = url; },
    });
  });
  assert.equal(navigatedAfterPersist, true);
  assert.equal(navigatedUrl, `${origin}/#/job/${jobId}`);
});

test('Needs proof #3: independently missing identity storage while prior hosted outbox remains blocks replay into a different owner/workspace and preserves same-workspace and legacy recoverability', async (t) => {
  hostedSession.resetHostedSessionForTests();
  jobSync.resetSyncForTests();
  idb.databases.clear();
  domWindow.localStorage.clear();
  setBrowserOnline(true);

  const origin = 'http://127.0.0.1:5197';
  const scheduleStorageMod = await vite.ssrLoadModule('/src/schedule/storage.ts');
  const drawsStorageMod = await vite.ssrLoadModule('/src/draws/draft-storage.ts');

  t.after(() => {
    hostedSession.resetHostedSessionForTests();
    jobSync.resetSyncForTests();
  });

  // 1. Sign in as Workspace Alpha (owner-a / ws-alpha) and create pending outboxes in Jobs (IDB), Schedule, and Draws.
  await hostedSession.applyHostedSessionProbeAsync(
    { status: 'open', mode: 'cloudflare_access', email: 'owner-a@synthetic.example', workspaceId: 'ws-alpha' },
    origin,
    domWindow.localStorage,
  );
  assert.equal(hostedSession.getHostedRuntimeStatus().kind, 'active');

  const jobId = 'SYN-WS-ISO-1';
  const snap: JobSnapshot = {
    jobId,
    customerName: 'Alpha Pending Edit',
    customerPhone: '555-0101',
    siteLabel: '1 Alpha Way',
    templateId: starterTemplate.id,
    draft: deriveDraft(starterTemplate, jobId),
    documents: [],
  };
  await jobSync.persistRecord({
    snapshot: snap,
    baseRevision: 1,
    pending: { opId: 'op-alpha-1', snapshot: snap, submitted: false },
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 2,
    stored: false,
    browserSaveError: false,
    writerId: 'tab-alpha',
  });

  const schedStorage = scheduleStorageMod.createScheduleDraftStorage(domWindow.localStorage);
  const schedDoc = startFromTemplate(scheduleTemplates[0]!, jobId, '2027-06-01');
  const pendingSched = editLocal(
    localScheduleFromServer(jobId, { revision: 1, document: schedDoc }),
    { kind: 'setDuration', taskId: 'slab', durationDays: 8 },
    () => 'sched-alpha-1',
  );
  assert.equal(schedStorage.save(pendingSched), true);

  // 2a. Independently clear localStorage completely (wiping projects.hostedWorkspaceIdentity.v1 and Schedule draft)
  // while the IndexedDB Jobs outbox AND IDB identity mirror remain.
  domWindow.localStorage.clear();
  assert.equal(hostedSession.readHostedWorkspaceIdentity(origin, domWindow.localStorage), null);

  // Also test wiping the separate IDB identity mirror so ONLY the IndexedDB Jobs outbox record remains!
  idb.databases.delete('projects-hosted-session');

  // Present a DIFFERENT verified owner/workspace (owner-b / ws-beta) -> MUST pause as workspace_mismatch!
  let serverWrites = 0;
  t.mock.method(globalThis, 'fetch', (async (input, init) => {
    const url = String(input);
    if (url === '/api/auth/session') {
      return new Response(JSON.stringify({
        authenticated: true,
        mode: 'cloudflare_access',
        owner: { email: 'owner-b@synthetic.example' },
        workspaceId: 'ws-beta',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (init?.method === 'POST') serverWrites += 1;
    return new Response(JSON.stringify({ status: 'accepted' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch);

  await hostedSession.recheckHostedSession(globalThis.fetch, domWindow.localStorage, origin);
  assert.equal(hostedSession.getHostedRuntimeStatus().kind, 'workspace_mismatch', 'Missing localStorage + IDB mirror must still detect mismatch from prior hosted IndexedDB outbox');
  assert.equal(hostedSession.isHostedSyncPaused(), true);

  // Attempting to flush the pending Job outbox must send ZERO requests and preserve the IndexedDB record untouched.
  await jobSync.flushJob(jobId);
  assert.equal(serverWrites, 0, 'Pending edits from ws-alpha must NEVER replay into ws-beta');
  const preservedJob = idb.databases.get('projects-estimate-local')?.get('jobs')?.get(jobId) as LocalRecord | undefined;
  assert.equal(preservedJob?.pending?.opId, 'op-alpha-1', 'Pending outbox must NOT be purged on mismatch');

  // 2b. Also verify same email + different workspaceId is rejected without replay.
  await hostedSession.applyHostedSessionProbeAsync(
    { status: 'open', mode: 'cloudflare_access', email: 'owner-a@synthetic.example', workspaceId: 'ws-beta' },
    origin,
    domWindow.localStorage,
  );
  assert.equal(hostedSession.getHostedRuntimeStatus().kind, 'workspace_mismatch');
  await jobSync.flushJob(jobId);
  assert.equal(serverWrites, 0);

  // 2c. Verify Schedule outbox in localStorage when ONLY projects.hostedWorkspaceIdentity.v1 is deleted.
  // First restore Alpha, save Schedule outbox, then delete ONLY the identity key + IDB mirror.
  await hostedSession.applyHostedSessionProbeAsync(
    { status: 'open', mode: 'cloudflare_access', email: 'owner-a@synthetic.example', workspaceId: 'ws-alpha' },
    origin,
    domWindow.localStorage,
  );
  assert.equal(hostedSession.getHostedRuntimeStatus().kind, 'active');
  assert.equal(schedStorage.save(pendingSched), true);
  domWindow.localStorage.removeItem('projects.hostedWorkspaceIdentity.v1');
  idb.databases.delete('projects-hosted-session');
  // Clear jobs IDB to isolate Schedule localStorage outbox check.
  const savedAlphaJob = structuredClone(preservedJob!);
  idb.databases.delete('projects-estimate-local');

  await hostedSession.applyHostedSessionProbeAsync(
    { status: 'open', mode: 'cloudflare_access', email: 'owner-b@synthetic.example', workspaceId: 'ws-beta' },
    origin,
    domWindow.localStorage,
  );
  assert.equal(hostedSession.getHostedRuntimeStatus().kind, 'workspace_mismatch', 'Schedule draft envelope workspace must block different owner/workspace when identity key is missing');
  let schedReplayCalls = 0;
  const schedStep = await scheduleSync.syncScheduleOnce(
    { get: () => pendingSched, set: () => {} },
    {
      async save(req) { schedReplayCalls += 1; return { kind: 'accepted', requestId: req.requestId, revision: 2, schedule: req.schedule }; },
      async read() { return { revision: 1, document: schedDoc, history: [] }; },
    },
    { retryScheduled: true, draftWorkspace: () => schedStorage.workspaceOf?.(jobId) ?? null },
  );
  assert.equal(schedStep, 'paused');
  assert.equal(schedReplayCalls, 0, 'Pending Schedule draft must not replay into ws-beta');
  assert.equal(schedStorage.load(jobId).status, 'loaded', 'Schedule draft must NOT be purged');

  // 2d. Verify Draws outbox in localStorage when ONLY projects.hostedWorkspaceIdentity.v1 is deleted.
  const drawDir = mkdtempSync(join(tmpdir(), 'ws-iso-draws-'));
  t.after(() => rmSync(drawDir, { recursive: true, force: true }));
  const drawStore = createJobStore(drawDir);
  const drawActor = { kind: 'person' } as const;
  const runDrawOp = (name: string, input: Record<string, unknown>) => {
    const res = runOperation(drawStore, name, { jobId, ...input }, drawActor);
    if (!res.ok) assert.fail(`${name}: ${res.error.code}: ${res.error.message}`);
    return res.result as Record<string, unknown>;
  };
  runDrawOp('job.create', { customerName: 'Alpha Pending Edit', siteLabel: '1 Alpha Way' });
  const estStart = runDrawOp('estimate.start', { baseRevision: 1, requestId: 'ws-est-1' }) as { revision: number };
  const estQty = runDrawOp('estimate.set_quantity', { baseRevision: estStart.revision, requestId: 'ws-est-2', lineId: 'exterior-doors', quantity: 2 }) as { revision: number };
  runDrawOp('estimate.set_tax_rate', { baseRevision: estQty.revision, requestId: 'ws-est-3', taxRateBps: 0 });
  runDrawOp('estimate.accept', { requestId: 'ws-acc-1', contingencyCents: 25_000 });
  runDrawOp('draws.create_draft', { baseRevision: 1, requestId: 'ws-draft-1', drawId: 'draw-1' });
  const drawStateAnswer = runOperation(drawStore, 'draws.get_book', { jobId }, drawActor);
  const drawState = stateFromReadAnswer(drawStateAnswer as Parameters<typeof stateFromReadAnswer>[0])!;
  const drawBase: DrawsBase = { book: drawState.book, revision: drawState.revision!, invoices: drawState.invoices ?? {} };
  const queuedDraw = enqueue(
    localDrawsFromServer(jobId, drawBase),
    { type: 'set_line_amount', drawId: 'draw-1', lineId: 'exterior-doors', currentCents: 5_000 },
    () => 'draw-alpha-1',
  );
  assert.equal(queuedDraw.ok, true);
  domWindow.localStorage.clear();
  await hostedSession.applyHostedSessionProbeAsync(
    { status: 'open', mode: 'cloudflare_access', email: 'owner-a@synthetic.example', workspaceId: 'ws-alpha' },
    origin,
    domWindow.localStorage,
  );
  const drawsStorageAlpha = drawsStorageMod.createDrawsDraftStorage(domWindow.localStorage);
  assert.equal(drawsStorageAlpha.save(queuedDraw.record), true);
  domWindow.localStorage.removeItem('projects.hostedWorkspaceIdentity.v1');
  idb.databases.delete('projects-hosted-session');

  await hostedSession.applyHostedSessionProbeAsync(
    { status: 'open', mode: 'cloudflare_access', email: 'owner-b@synthetic.example', workspaceId: 'ws-beta' },
    origin,
    domWindow.localStorage,
  );
  assert.equal(hostedSession.getHostedRuntimeStatus().kind, 'workspace_mismatch', 'Draws draft envelope workspace must block different owner/workspace when identity key is missing');
  let drawsReplayCalls = 0;
  const drawsStep = await drawsSync.syncDrawsOnce(
    { get: () => queuedDraw.record, set: () => {} },
    {
      async read() { return drawBase; },
      async history() { return []; },
      async send(req) { drawsReplayCalls += 1; return { ok: true, requestId: req.requestId, revision: 3, book: drawBase.book }; },
    },
    { retryScheduled: true, draftWorkspace: () => drawsStorageAlpha.workspaceOf?.(jobId) ?? null },
  );
  assert.equal(drawsStep, 'paused');
  assert.equal(drawsReplayCalls, 0, 'Pending Draws draft must not replay into ws-beta');
  assert.equal(drawsStorageAlpha.load(jobId).status, 'loaded', 'Draws draft must NOT be purged');

  // 3. Same-workspace recoverability: signing back in as owner-a / ws-alpha repairs identity and resumes cleanly.
  idb.databases.set('projects-estimate-local', new Map([['jobs', new Map([[jobId, savedAlphaJob]])]]));
  await hostedSession.applyHostedSessionProbeAsync(
    { status: 'open', mode: 'cloudflare_access', email: 'owner-a@synthetic.example', workspaceId: 'ws-alpha' },
    origin,
    domWindow.localStorage,
  );
  assert.equal(hostedSession.getHostedRuntimeStatus().kind, 'active', 'Same owner/workspace must recover cleanly');
  assert.equal(hostedSession.isHostedSyncPaused(), false);
  assert.equal(hostedSession.readHostedWorkspaceIdentity(origin, domWindow.localStorage)?.workspaceId, 'ws-alpha');

  // 4. Pre-existing unstamped device data (created before hosted workspace stamping) remains recoverable without rewrite.
  hostedSession.resetHostedSessionForTests();
  domWindow.localStorage.clear();
  idb.databases.clear();
  const legacyJob: LocalRecord = { ...savedAlphaJob, hostedWorkspace: undefined };
  idb.databases.set('projects-estimate-local', new Map([['jobs', new Map([[jobId, legacyJob]])]]));
  const drawsStorage = drawsStorageMod.createDrawsDraftStorage(domWindow.localStorage);
  assert.equal(drawsStorage.load(jobId).status, 'none');

  await hostedSession.applyHostedSessionProbeAsync(
    { status: 'open', mode: 'cloudflare_access', email: 'owner-a@synthetic.example', workspaceId: 'ws-alpha' },
    origin,
    domWindow.localStorage,
  );
  assert.equal(hostedSession.getHostedRuntimeStatus().kind, 'active', 'Unstamped pre-existing device data must remain recoverable without data rewrite');
});
