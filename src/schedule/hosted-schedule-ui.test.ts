import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window, type HTMLButtonElement, type HTMLInputElement } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import type { HostedEnv, R2BucketLike, SqlCursorLike, SqlValue, TransactionalStorageLike } from '../../cloudflare/types.ts';
import { handleHostedFetch, handleWorkspaceApiRequest } from '../../cloudflare/workspace-handler.ts';
import { createHostedWorkspaceStore } from '../../cloudflare/workspace-store.ts';
import { taskById, type ScheduleDocument } from './model.ts';
import { editLocal, localFromServer, markSending, type LocalSchedule } from './offline-draft.ts';
import { createScheduleDraftStorage } from './storage.ts';
import { resetHostedSessionForTests } from '../ui/hosted-session.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const window = new Window({ url: 'https://projects.synthetic.test/#/job/SYN-UI-1/schedule', settings: { enableJavaScriptEvaluation: false } });
const document = window.document;
const browserGlobals = {
  window,
  document,
  location: window.location,
  localStorage: window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
  MutationObserver: window.MutationObserver,
  ResizeObserver: window.ResizeObserver,
  HTMLElement: window.HTMLElement,
  requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  getComputedStyle: window.getComputedStyle.bind(window),
  matchMedia: window.matchMedia.bind(window),
  CSS: { escape: (value: string) => value.replace(/([^\w-])/g, '\\$1') },
};

let vite: ViteDevServer;
let createRoot: typeof import('react-dom/client').createRoot;
let AppShell: typeof import('../shell/AppShell.tsx').AppShell;
let ScheduleRoute: typeof import('./ScheduleRoute.tsx').ScheduleRoute;

before(async () => {
  window.happyDOM.setViewport({ width: 1318, height: 900 });
  Object.assign(globalThis, browserGlobals);
  // Minimal DilliGrid mount harness so SheetGrid renders every React cell portal into [data-grid-host] in happy-dom.
  (window as unknown as { DilliGrid?: unknown }).DilliGrid = {
    version: 'test',
    create(doc: Document, options: { host?: HTMLElement }) {
      const host = options.host ?? doc.querySelector('[data-grid-host]');
      return {
        async mount(beforeReady?: Promise<unknown>) {
          await beforeReady;
          return true;
        },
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
        destroy() {
          host?.replaceChildren();
        },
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
  ({ AppShell } = await vite.ssrLoadModule('/src/shell/AppShell.tsx'));
  ({ ScheduleRoute } = await vite.ssrLoadModule('/src/schedule/ScheduleRoute.tsx'));
});

after(async () => {
  await vite?.close();
  await window.close();
  for (const key of Object.keys(browserGlobals)) Reflect.deleteProperty(globalThis, key);
});

function createNodeSqliteStorage(dbPath: string): { storage: TransactionalStorageLike; close: () => void } {
  const db = new DatabaseSync(dbPath);
  const storage: TransactionalStorageLike = {
    sql: {
      exec<T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: SqlValue[]): SqlCursorLike<T> {
        const stmt = db.prepare(query);
        const rows = stmt.all(...(bindings as never[])) as T[];
        return {
          toArray: () => rows,
          one() {
            if (rows.length !== 1) throw new Error(`expected 1 row, got ${rows.length}`);
            return rows[0]!;
          },
        };
      },
    },
    transactionSync<T>(closure: () => T): T {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = closure();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { storage, close: () => db.close() };
}

const noopR2: R2BucketLike = {
  async put() { return null; },
  async get() { return null; },
  async head() { return null; },
  async delete() {},
};

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function signRs256Jwt(privateKey: CryptoKey, kid: string, payload: Record<string, unknown>): Promise<string> {
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })));
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = `${header}.${body}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(signingInput));
  return `${signingInput}.${b64url(new Uint8Array(sig))}`;
}

async function hostedFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hosted-schedule-ui-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const teamDomain = 'https://synthetic-ui.cloudflareaccess.com';
  const aud = 'synthetic-ui-aud';
  const key = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pub = { ...(await crypto.subtle.exportKey('jwk', key.publicKey)), kid: 'ui-kid-1', alg: 'RS256', use: 'sig' };
  const nowMs = Date.UTC(2026, 11, 8, 16, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const ownerJwt = await signRs256Jwt(key.privateKey, 'ui-kid-1', {
    iss: teamDomain,
    aud: [aud],
    email: 'owner@synthetic.example',
    sub: 'owner-ui',
    iat: nowSec - 60,
    exp: nowSec + 600,
  });
  const authOptions = {
    nowMs,
    jwksCache: new Map(),
    fetcher: (async () => new Response(JSON.stringify({ keys: [pub] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
  };

  let sqlite = createNodeSqliteStorage(dbPath);
  let store = createHostedWorkspaceStore(sqlite.storage, 'synthetic-ui');
  let forceUnauthorized = false;

  const makeEnv = (): HostedEnv => ({
    ASSETS: { async fetch() { return new Response('', { status: 200 }); } },
    PROJECTS_WORKSPACE: {
      idFromName: (name) => name,
      get: () => ({
        fetch: (request) => handleWorkspaceApiRequest(store, noopR2, 'synthetic-ui', request instanceof Request ? request : new Request(request)),
      }),
      getByName: () => ({
        fetch: (request) => handleWorkspaceApiRequest(store, noopR2, 'synthetic-ui', request instanceof Request ? request : new Request(request)),
      }),
    },
    PROJECTS_FILES: noopR2,
    WORKSPACE_ID: 'synthetic-ui',
    OWNER_EMAILS: 'owner@synthetic.example',
    CF_ACCESS_TEAM_DOMAIN: teamDomain,
    CF_ACCESS_AUD: aud,
  });

  window.localStorage.clear();
  resetHostedSessionForTests();
  t.after(() => {
    resetHostedSessionForTests();
    window.localStorage.clear();
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const hostedFetch = async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const rawUrl = String(url);
    const fullUrl = rawUrl.startsWith('http') ? rawUrl : `https://projects.synthetic.test${rawUrl}`;
    const headers = new Headers(init?.headers);
    headers.set('origin', 'https://projects.synthetic.test');
    if (!forceUnauthorized) headers.set('cf-access-jwt-assertion', ownerJwt);
    return handleHostedFetch(new Request(fullUrl, { ...init, headers }), makeEnv(), authOptions);
  };
  t.mock.method(globalThis, 'fetch', hostedFetch);

  const callOp = async (op: string, input: Record<string, unknown>) => {
    const res = await hostedFetch(`/api/operations/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input, actor: { kind: 'person' } }),
    });
    return { status: res.status, body: await res.json() as { ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } } };
  };

  return {
    storage: createScheduleDraftStorage(window.localStorage),
    callOp,
    setUnauthorized(value: boolean) { forceUnauthorized = value; },
    restartStore() {
      sqlite.close();
      sqlite = createNodeSqliteStorage(dbPath);
      store = createHostedWorkspaceStore(sqlite.storage, 'synthetic-ui');
    },
    readSchedule(jobId: string) {
      return store.schedules.read(jobId);
    },
  };
}

async function settle() {
  for (let round = 0; round < 8; round += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
  }
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
}

function mountRoute(t: TestContext, jobId: string) {
  const container = document.createElement('div');
  document.body.append(container);
  const rootApp = createRoot(container as unknown as HTMLElement);
  let mounted = true;
  const unmount = async () => {
    if (!mounted) return;
    mounted = false;
    await act(async () => rootApp.unmount());
    container.remove();
  };
  t.after(unmount);
  return {
    container,
    render: () => act(async () => rootApp.render(
      createElement(
        AppShell,
        {
          route: { name: 'schedule', jobId },
          jobId,
          customer: 'Synthetic Customer',
          stage: { hasEstimate: false, accepted: false },
          jobCount: 1,
          title: null,
          children: createElement(ScheduleRoute, { jobId }),
        },
      ),
    )),
    unmount,
  };
}

test('desktop hosted Schedule UI: empty state -> Start schedule -> edit/confirm/done -> conflict Keep my copy -> draft recovery -> SQLite restart reopen', async (t) => {
  window.happyDOM.setViewport({ width: 1318, height: 900 });
  const fx = await hostedFixture(t);
  const jobId = 'SYN-UI-DESK';
  assert.equal((await fx.callOp('job.create', { jobId, customerName: 'Synthetic Desk', siteLabel: '10 Desk Way' })).status, 200);

  // 1. Open empty Schedule -> Start schedule -> Create with anchor date.
  const screen = mountRoute(t, jobId);
  await screen.render();
  await settle();
  const startBtn = [...screen.container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Start schedule') as HTMLButtonElement | undefined;
  assert.ok(startBtn, 'empty hosted Schedule should show Start schedule');

  await act(async () => { startBtn.click(); });
  await settle();
  const dialog = screen.container.querySelector('dialog');
  assert.ok(dialog, 'Start schedule dialog should open');
  const dateInput = dialog.querySelector('input[type="date"]') as unknown as HTMLInputElement;
  assert.ok(dateInput);
  await act(async () => { setInputValue(dateInput, '2027-03-01'); });
  const form = dialog.querySelector('form')!;
  await act(async () => { form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
  await settle();

  const saved1 = fx.readSchedule(jobId);
  assert.ok(saved1, 'schedule.start should persist revision 1 in DO SQLite');
  assert.equal(saved1.revision, 1);
  assert.equal(saved1.document.anchorDate, '2027-03-01');

  // 2. Toggle excavation Done and confirm foundation in the desktop sheet.
  const doneBox = screen.container.querySelector('input[aria-label="Excavation done"]') as unknown as HTMLInputElement;
  assert.ok(doneBox, 'desktop sheet should render Done checkbox');
  await act(async () => { doneBox.click(); });
  await settle();

  const confirmFoundation = screen.container.querySelector('button[aria-label="Foundation walls: tentative"]') as unknown as HTMLButtonElement;
  assert.ok(confirmFoundation, 'desktop sheet should render Confirmed toggle');
  await act(async () => { confirmFoundation.click(); });
  await settle();

  const savedAfterEdits = fx.readSchedule(jobId)!;
  assert.equal(taskById(savedAfterEdits.document, 'excavation').complete, true);
  assert.equal(taskById(savedAfterEdits.document, 'foundation').confirmed, true);

  // 3. Conflict recovery: simulate a competing server save while the browser has an unsent edit, then choose Keep my copy.
  await screen.unmount();
  const baseRevision = savedAfterEdits.revision;
  const localEdited = editLocal(
    localFromServer(jobId, { revision: baseRevision, document: savedAfterEdits.document }),
    { kind: 'rename', taskId: 'framing', name: 'Browser Framing Copy' },
  );
  fx.storage.save(localEdited);
  const competing = await fx.callOp('schedule.task.rename', {
    jobId,
    baseRevision,
    requestId: 'req-compete-desk',
    taskId: 'framing',
    name: 'Competing Server Framing',
  });
  assert.equal(competing.status, 200);

  const conflictScreen = mountRoute(t, jobId);
  await conflictScreen.render();
  await settle();
  const conflictPanel = conflictScreen.container.querySelector('.sync-panel.is-conflict');
  assert.ok(conflictPanel, 'conflict panel should appear when hosted server moved ahead');
  const keepBtn = [...conflictPanel.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Keep my copy') as HTMLButtonElement;
  await act(async () => { keepBtn.click(); });
  await settle();
  const confirmKeep = [...conflictPanel.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Keep my copy') as HTMLButtonElement;
  await act(async () => { confirmKeep.click(); });
  await settle();

  const resolved = fx.readSchedule(jobId)!;
  assert.equal(resolved.revision, baseRevision + 2);
  assert.equal(taskById(resolved.document, 'framing').name, 'Browser Framing Copy');
  await conflictScreen.unmount();

  // 4. Draft recovery: a save left `sending` when the page closed checks server history and converges without duplicating revisions.
  const sending = markSending(
    editLocal(localFromServer(jobId, { revision: resolved.revision, document: resolved.document }), { kind: 'setDuration', taskId: 'slab', durationDays: 5 }),
    Date.now(),
  );
  const preLanded = await fx.callOp('schedule.save', {
    jobId,
    baseRevision: resolved.revision,
    requestId: sending.pending!.requestId,
    schedule: sending.pending!.document,
  });
  assert.equal(preLanded.status, 200);
  fx.storage.save(sending);

  const recoveryScreen = mountRoute(t, jobId);
  await recoveryScreen.render();
  await settle();
  const notice = recoveryScreen.container.querySelector('.sync-notice')?.textContent ?? '';
  assert.match(notice, /page closed while a save was being sent/i);
  assert.equal(fx.readSchedule(jobId)!.revision, resolved.revision + 1, 'should not create a duplicate revision');
  const recoveredDraft = fx.storage.peek(jobId) as LocalSchedule;
  assert.equal(recoveredDraft.saveState, 'synced');
  await recoveryScreen.unmount();

  // 5. Cold DO SQLite restart + empty localStorage: reopen loads exact persisted state from SQLite.
  fx.restartStore();
  window.localStorage.clear();
  const reopenedScreen = mountRoute(t, jobId);
  await reopenedScreen.render();
  await settle();
  const persistedDone = reopenedScreen.container.querySelector('input[aria-label="Excavation done"]') as unknown as HTMLInputElement;
  assert.equal(persistedDone.checked, true);
  const storedAfterReopen = fx.storage.peek(jobId) as LocalSchedule;
  assert.equal(storedAfterReopen.saveState, 'synced');
  assert.equal(taskById(storedAfterReopen.document, 'slab').durationDays, 5);
  assert.equal(taskById(storedAfterReopen.document, 'framing').name, 'Browser Framing Copy');
  await reopenedScreen.unmount();
});

test('phone (360px) hosted Schedule UI: quick Start date edit, Done toggle, read-only Calendar, and 401 refusal preserves edits', async (t) => {
  window.happyDOM.setViewport({ width: 360, height: 780 });
  const fx = await hostedFixture(t);
  const jobId = 'SYN-UI-PHONE';
  assert.equal((await fx.callOp('job.create', { jobId, customerName: 'Synthetic Phone', siteLabel: '360 Narrow St' })).status, 200);
  assert.equal((await fx.callOp('schedule.start', { jobId, requestId: 'phone-start', anchorDate: '2027-03-01' })).status, 200);

  const screen = mountRoute(t, jobId);
  await screen.render();
  await settle();

  // 1. Tap a task in narrow phone mode -> task pane opens with Start quick edit first.
  const openFoundation = [...screen.container.querySelectorAll('button.row-open')].find((b) => b.textContent?.trim() === 'Foundation walls') as HTMLButtonElement | undefined;
  assert.ok(openFoundation, 'phone layout should render tappable task title');
  await act(async () => { openFoundation.click(); });
  await settle();

  const pane = screen.container.querySelector('[data-task-pane="foundation"]');
  assert.ok(pane, 'tapping Foundation walls should open its task pane');
  const firstField = pane.querySelector('.pane-fields .helper-field span');
  assert.equal(firstField?.textContent?.trim(), 'Start', 'phone task pane must place Start quick edit first');

  const startInput = pane.querySelector('input[aria-label="Foundation walls start"]') as unknown as HTMLInputElement;
  assert.ok(startInput);
  await act(async () => { setInputValue(startInput, '2027-03-17'); });
  await settle();
  const saveDateBtn = pane.querySelector('button[aria-label="Save Foundation walls start"]') as HTMLButtonElement | null;
  if (saveDateBtn) {
    await act(async () => { saveDateBtn.click(); });
  } else {
    await act(async () => { startInput.dispatchEvent(new window.Event('blur', { bubbles: true })); });
  }
  await settle();

  const afterStartEdit = fx.readSchedule(jobId)!;
  assert.equal(taskById(afterStartEdit.document, 'foundation').start, '2027-03-17');
  assert.equal(taskById(afterStartEdit.document, 'foundation').scheduleMode, 'pinned');

  // 2. Toggle Done inside phone task pane -> persists to DO SQLite.
  const paneDone = pane.querySelector('input[aria-label="Foundation walls done"]') as unknown as HTMLInputElement;
  assert.ok(paneDone);
  await act(async () => { paneDone.click(); });
  await settle();
  const afterDone = fx.readSchedule(jobId)!;
  assert.equal(taskById(afterDone.document, 'foundation').complete, true);

  // 3. Switch to Calendar view -> read-only, never bumps revision.
  const revBeforeCal = afterDone.revision;
  const calBtn = [...screen.container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Calendar') as HTMLButtonElement;
  await act(async () => { calBtn.click(); });
  await settle();
  assert.ok(screen.container.querySelector('.schedule-calendar'), 'Calendar view should render');
  assert.equal(fx.readSchedule(jobId)!.revision, revBeforeCal, 'browsing Calendar must never write');

  // 4. Switch back to Sheet, simulate expired Access session (401 unauthorized), make an edit -> hosted sign-in alert pauses sync without losing edits.
  const sheetBtn = [...screen.container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Sheet') as HTMLButtonElement;
  await act(async () => { sheetBtn.click(); });
  await settle();
  fx.setUnauthorized(true);
  const confirmExc = screen.container.querySelector('button[aria-label="Excavation: tentative"]') as HTMLButtonElement;
  await act(async () => { confirmExc.click(); });
  await settle();

  assert.ok(screen.container.querySelector('[data-hosted-session-alert="auth_required"]'), '401 save should surface hosted sign-in alert cleanly');
  assert.equal(screen.container.querySelector('.sync-panel.is-refused'), null, '401 save must not show a content refusal panel');
  const pausedLocal = fx.storage.peek(jobId) as LocalSchedule;
  assert.equal(pausedLocal.saveState, 'uncertain');
  assert.equal(pausedLocal.retryScheduled, false);
  assert.equal(pausedLocal.refusal, null);
  assert.equal(taskById(pausedLocal.document, 'excavation').confirmed, true, 'device edit is preserved during 401 session expiry');

  // 5. Restore Access session and click Check session -> verified session resumes sync and saves cleanly to DO SQLite.
  fx.setUnauthorized(false);
  const checkSession = [...screen.container.querySelectorAll('[data-hosted-session-alert="auth_required"] button')].find((b) => b.textContent?.trim() === 'Check session') as HTMLButtonElement;
  assert.ok(checkSession, 'hosted sign-in alert should offer Check session');
  await act(async () => { checkSession.click(); });
  await settle();
  const savedAfterRetry = fx.readSchedule(jobId)!;
  assert.equal(taskById(savedAfterRetry.document, 'excavation').confirmed, true);
  assert.equal((fx.storage.peek(jobId) as LocalSchedule).saveState, 'synced');

  await screen.unmount();
});
