/**
 * Hosted vs local Customer Draws capability and stale-queue recovery regressions:
 * 1. Hosted context (Cloudflare Worker + HostedAuthGate + DrawsWorkspace):
 *    - Record and Reverse stay unhosted (501 operation_not_hosted_yet).
 *    - UI does not offer "Add customer draw from…" or "Reverse" in hosted mode and shows clear feedback.
 *    - Existing read-only customer draw history still renders without a Reverse button.
 *    - Subsequent supported working Draw edits save immediately to DO SQLite without queue wedging.
 *    - Offline reload on a previously seen hosted origin keeps customer draw controls disabled.
 * 2. Local context (local loopback Node API catalog):
 *    - Keeps the exact same "Add customer draw from…", form/review dialog, and "Reverse" controls and saves normally.
 * 3. Stale previously queued unsupported hosted command recovery:
 *    - Preserves refused/queued stale `record_customer_draw` across reloads without silently dropping legitimate writes.
 *    - Dropping the refused edit via the actual UI ("Drop this edit" -> confirm) recovers cleanly and drains later pending edits to DO SQLite.
 *    - Preserves conflict resolution when a competing server write advances revision while a stale customer draw + later supported edit wait in queue.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window, type HTMLButtonElement, type HTMLInputElement, type HTMLSelectElement } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import type { HostedEnv, R2BucketLike, SqlCursorLike, SqlValue, TransactionalStorageLike } from '../../cloudflare/types.ts';
import { handleHostedFetch, handleWorkspaceApiRequest } from '../../cloudflare/workspace-handler.ts';
import { createHostedWorkspaceStore } from '../../cloudflare/workspace-store.ts';
import { createJobStore } from '../../server/job-store.ts';
import { catalogView, runOperation as runLocalOperation } from '../../server/operations.ts';
import { createDrawsDraftStorage, peekDrawsDraft } from './draft-storage.ts';
import {
  customerDrawRecordUnavailableMessage,
  customerDrawBothUnavailableMessage,
} from './host-capabilities.ts';
import { applyRefused, enqueue, localFromServer, markSending, type LocalDraws } from './offline-draft.ts';
import { readDrawsStanding } from './http-transport.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const window = new Window({ url: 'https://projects.synthetic.test/#/job/SYN-CD-1/draws', settings: { enableJavaScriptEvaluation: false } });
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
let HostedAuthGate: typeof import('../ui/HostedAuthGate.tsx').HostedAuthGate;
let DrawsWorkspace: typeof import('./DrawsWorkspace.tsx').DrawsWorkspace;

before(async () => {
  window.happyDOM.setViewport({ width: 1360, height: 900 });
  Object.assign(globalThis, browserGlobals);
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
  ({ HostedAuthGate } = await vite.ssrLoadModule('/src/ui/HostedAuthGate.tsx'));
  ({ DrawsWorkspace } = await vite.ssrLoadModule('/src/draws/DrawsWorkspace.tsx'));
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

function createMemoryR2(): R2BucketLike {
  const map = new Map<string, Uint8Array>();
  return {
    async put(key, value) {
      const bytes = value instanceof Uint8Array
        ? new Uint8Array(value)
        : value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new TextEncoder().encode(String(value));
      map.set(key, bytes);
      return { key, size: bytes.byteLength, etag: 'etag-1' };
    },
    async get(key) {
      const bytes = map.get(key);
      if (!bytes) return null;
      return {
        key,
        size: bytes.byteLength,
        etag: 'etag-1',
        async arrayBuffer() { return bytes.slice().buffer; },
      };
    },
    async head(key) {
      const bytes = map.get(key);
      return bytes ? { key, size: bytes.byteLength, etag: 'etag-1' } : null;
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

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
  const dir = mkdtempSync(join(tmpdir(), 'hosted-customer-draws-ui-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const teamDomain = 'https://synthetic-cd.cloudflareaccess.com';
  const aud = 'synthetic-cd-aud';
  const key = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pub = { ...(await crypto.subtle.exportKey('jwk', key.publicKey)), kid: 'cd-kid-1', alg: 'RS256', use: 'sig' };
  const nowMs = Date.UTC(2026, 11, 8, 16, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const ownerJwt = await signRs256Jwt(key.privateKey, 'cd-kid-1', {
    iss: teamDomain,
    aud: [aud],
    email: 'owner@synthetic.example',
    sub: 'owner-cd',
    iat: nowSec - 60,
    exp: nowSec + 600,
  });
  const authOptions = {
    nowMs,
    jwksCache: new Map(),
    fetcher: (async () => new Response(JSON.stringify({ keys: [pub] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
  };

  const sqlite = createNodeSqliteStorage(dbPath);
  const store = createHostedWorkspaceStore(sqlite.storage, 'synthetic-cd');
  const r2 = createMemoryR2();
  let offline = false;
  const sentOps: string[] = [];

  const { readFileSync } = await import('node:fs');
  const fontAssets = {
    async fetch(request: Request | string) {
      const url = new URL(typeof request === 'string' ? request : request.url);
      const file = decodeURIComponent(url.pathname.replace(/^\/_paper-fonts\//, ''));
      const bytes = readFileSync(join(root, 'src', 'documents', 'fonts', file));
      return new Response(bytes, { status: 200, headers: { 'content-type': 'font/ttf' } });
    },
  };

  const env: HostedEnv = {
    ASSETS: fontAssets,
    PROJECTS_WORKSPACE: {
      idFromName: (name) => name,
      get: () => ({
        fetch: (request) => handleWorkspaceApiRequest(store, r2, 'synthetic-cd', request instanceof Request ? request : new Request(request), { assets: fontAssets }),
      }),
      getByName: () => ({
        fetch: (request) => handleWorkspaceApiRequest(store, r2, 'synthetic-cd', request instanceof Request ? request : new Request(request), { assets: fontAssets }),
      }),
    },
    PROJECTS_FILES: r2,
    WORKSPACE_ID: 'synthetic-cd',
    OWNER_EMAILS: 'owner@synthetic.example',
    CF_ACCESS_TEAM_DOMAIN: teamDomain,
    CF_ACCESS_AUD: aud,
  };

  window.localStorage.clear();
  t.after(() => {
    window.localStorage.clear();
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const hostedFetch = async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (offline) throw new TypeError('Failed to fetch');
    const rawUrl = String(url);
    if (rawUrl.startsWith('/api/operations/') && init?.method === 'POST') {
      sentOps.push(rawUrl.replace('/api/operations/', ''));
    }
    const fullUrl = rawUrl.startsWith('http') ? rawUrl : `https://projects.synthetic.test${rawUrl}`;
    const headers = new Headers(init?.headers);
    headers.set('origin', 'https://projects.synthetic.test');
    headers.set('cf-access-jwt-assertion', ownerJwt);
    return handleHostedFetch(new Request(fullUrl, { ...init, headers }), env, authOptions);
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

  async function seedAcceptedJob(jobId: string) {
    assert.equal((await callOp('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '10 Hosted Ave' })).status, 200);
    const s = await callOp('estimate.start', { jobId, baseRevision: 1, requestId: `${jobId}-start` });
    assert.equal(s.status, 200);
    const initialDraft = (s.body.result as {
      snapshot: {
        draft: {
          categories: Array<{ categoryId: string }>;
          items: Array<{ itemId: string; categoryId: string }>;
          lines: Array<{ lineId: string; itemId: string }>;
        };
      };
    }).snapshot.draft;
    let rev = (s.body.result as { revision: number }).revision;
    const keepLine = initialDraft.lines[0]!;
    for (let i = 1; i < initialDraft.lines.length; i += 1) {
      const rm = await callOp('estimate.remove_line', { jobId, baseRevision: rev, requestId: `${jobId}-rm-${i}`, lineId: initialDraft.lines[i]!.lineId });
      assert.equal(rm.status, 200);
      rev = (rm.body.result as { revision: number }).revision;
    }
    for (const item of initialDraft.items) {
      if (item.itemId !== keepLine.itemId) {
        const rm = await callOp('estimate.remove_item', { jobId, baseRevision: rev, requestId: `${jobId}-rmi-${item.itemId}`, itemId: item.itemId });
        assert.equal(rm.status, 200);
        rev = (rm.body.result as { revision: number }).revision;
      }
    }
    const keepCatId = initialDraft.items.find((i) => i.itemId === keepLine.itemId)!.categoryId;
    for (const cat of initialDraft.categories) {
      if (cat.categoryId !== keepCatId) {
        const rm = await callOp('estimate.remove_category', { jobId, baseRevision: rev, requestId: `${jobId}-rmc-${cat.categoryId}`, categoryId: cat.categoryId });
        assert.equal(rm.status, 200);
        rev = (rm.body.result as { revision: number }).revision;
      }
    }
    const lineId = keepLine.lineId;
    const q = await callOp('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `${jobId}-qty`, lineId, quantity: 5 });
    assert.equal(q.status, 200);
    rev = (q.body.result as { revision: number }).revision;
    const mc = await callOp('estimate.set_manual_cost', { jobId, baseRevision: rev, requestId: `${jobId}-cost`, lineId, manualCostCents: 100_000 });
    assert.equal(mc.status, 200);
    rev = (mc.body.result as { revision: number }).revision;
    const tx = await callOp('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: `${jobId}-tax`, taxRateBps: 0 });
    assert.equal(tx.status, 200);
    rev = (tx.body.result as { revision: number }).revision;
    const currentSettings = await callOp('billing.get_settings', {});
    assert.equal(currentSettings.status, 200);
    if ((currentSettings.body.result as { revision: number }).revision === 1) {
      const saveBiz = await callOp('billing.update_settings', {
        baseRevision: 1,
        requestId: `${jobId}-seed-biz`,
        business: {
          name: 'Synthetic Hosted Builder LLC',
          address: '100 Cedar Way\nBellingham, WA 98225',
          phone: '360-555-0190',
          email: 'office@hosted-builder.example',
          signerName: 'Jordan Synthetic',
          signerTitle: 'Managing Member',
        },
      });
      assert.equal(saveBiz.status, 200);
      const saveTerms = await callOp('documents.load_wording', {
        baseRevision: 1,
        requestId: `${jobId}-seed-terms`,
        pack: {
          schema: 'wording-pack/v1',
          source: 'Synthetic Hosted Test Pack',
          sample: false,
          papers: { 'contract.terms': { body: 'Synthetic approved terms for {business} and {customer}.' } },
        },
      });
      assert.equal(saveTerms.status, 200);
    }
    const acc = await callOp('estimate.accept', { jobId, requestId: `${jobId}-accept`, estimateRevision: rev, contingencyCents: 100_000 });
    assert.equal(acc.status, 200);
    const dr = await callOp('draws.create_draft', { jobId, baseRevision: 1, requestId: `${jobId}-draft`, drawId: 'draw-1' });
    assert.equal(dr.status, 200);
    return { lineId };
  }

  return {
    store,
    storage: createDrawsDraftStorage(window.localStorage),
    callOp,
    seedAcceptedJob,
    sentOps,
    setOffline(value: boolean) { offline = value; },
    readDraws(jobId: string) { return store.draws.read(jobId); },
  };
}

async function settle() {
  for (let round = 0; round < 10; round += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  }
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string) {
  Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!.call(select, value);
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
}

async function mountHostedDraws(t: TestContext, jobId: string) {
  const standing = await readDrawsStanding(jobId);
  assert.equal(standing.kind, 'accepted');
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
  await act(async () => {
    rootApp.render(
      createElement(
        HostedAuthGate,
        null,
        createElement(DrawsWorkspace, { jobId, base: standing.state, source: standing.source, initialDrawId: 'draw-1' }),
      ),
    );
  });
  await settle();
  return { container, unmount };
}

test('hosted Draws hides unhosted Add/Reverse customer draw controls with clear feedback while subsequent supported edits save cleanly', async (t) => {
  const fx = await hostedFixture(t);
  const jobId = 'SYN-CD-HOSTED';
  await fx.seedAcceptedJob(jobId);

  // Server still keeps both customer draw operations unhosted (501 operation_not_hosted_yet).
  assert.equal((await fx.callOp('draws.record_customer_draw', {})).status, 501);
  assert.equal((await fx.callOp('draws.reverse_customer_draw', {})).status, 501);

  const screen = await mountHostedDraws(t, jobId);
  const customerDraws = screen.container.querySelector('section[aria-label="Customer draws"]');
  assert.ok(customerDraws, 'Customer draws section stays visible to show Used summary and hosted note');
  assert.equal(customerDraws.querySelector('select[aria-label="Add customer draw from"]'), null, 'must not offer Add customer draw selector on hosted');
  assert.match(customerDraws.textContent ?? '', new RegExp(customerDrawRecordUnavailableMessage.replace('.', '\\.')));

  // Make a supported working Draw edit via the actual UI input -> saves immediately to DO SQLite.
  const amountInput = screen.container.querySelector('input[aria-label*="This Draw"]') as unknown as HTMLInputElement | null;
  assert.ok(amountInput, 'working Draw amount input must be editable');
  await act(async () => {
    setInputValue(amountInput, '250.00');
    amountInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await settle();

  const saved = fx.readDraws(jobId)!;
  assert.equal(saved.revision, 3, 'supported Draw edit must commit immediately to DO SQLite');
  assert.equal(saved.book.draws[0]!.entries.find((e) => e.currentCents === 25_000)?.currentCents, 25_000);
  assert.equal(screen.container.querySelector('.sync-panel.is-refused'), null, 'no refusal panel should appear');
  await screen.unmount();

  // Offline reload on a hosted origin preserves unavailable capability (never re-enables Add customer draw).
  fx.setOffline(true);
  const offlineScreen = await mountHostedDraws(t, jobId);
  const offlineSection = offlineScreen.container.querySelector('section[aria-label="Customer draws"]');
  assert.ok(offlineSection);
  assert.equal(offlineSection.querySelector('select[aria-label="Add customer draw from"]'), null, 'offline hosted reload must keep Add customer draw hidden');
  assert.match(offlineSection.textContent ?? '', /not available in the hosted workspace yet/i);
  await offlineScreen.unmount();
});

test('hosted Draws shows read-only customer draw history without Reverse button and understandable feedback', async (t) => {
  const fx = await hostedFixture(t);
  const jobId = 'SYN-CD-HIST';
  const { lineId } = await fx.seedAcceptedJob(jobId);

  // Seed a historical customerDraw entry directly on the Draw book (read-only view case).
  const current = fx.readDraws(jobId)!;
  const bookWithHistory = structuredClone(current.book);
  bookWithHistory.customerDraws = [{
    customerDrawId: 'cd-hist-1',
    sourceLineId: lineId,
    sourceLabel: current.book.lines[0]!.label,
    amountCents: 10_000,
    description: 'Synthetic historical customer purchase',
    date: '2026-12-01',
    at: '2026-12-01T12:00:00.000Z',
    requestId: 'req-hist-1',
    actor: { kind: 'person' },
  }];
  const screen = await (async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const rootApp = createRoot(container as unknown as HTMLElement);
    t.after(async () => {
      await act(async () => rootApp.unmount());
      container.remove();
    });
    await act(async () => {
      rootApp.render(
        createElement(
          HostedAuthGate,
          null,
          createElement(DrawsWorkspace, {
            jobId,
            base: { book: bookWithHistory, revision: current.revision, invoices: {} },
            source: 'server',
            initialDrawId: 'draw-1',
          }),
        ),
      );
    });
    await settle();
    return container;
  })();

  const section = screen.querySelector('section[aria-label="Customer draws"]')!;
  assert.ok(section.textContent?.includes('Synthetic historical customer purchase'), 'existing history must stay visible');
  assert.equal(section.querySelector('select[aria-label="Add customer draw from"]'), null);
  assert.equal([...section.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Reverse'), undefined, 'Reverse button must not be offered on hosted');
  assert.match(section.textContent ?? '', new RegExp(customerDrawBothUnavailableMessage.replace('.', '\\.')));
});

test('stale previously queued unsupported customer draw on hosted is preserved across reload and recoverable via Drop without losing later pending edits', async (t) => {
  const fx = await hostedFixture(t);
  const jobId = 'SYN-CD-STALE';
  const { lineId } = await fx.seedAcceptedJob(jobId);

  const serverRecord = fx.readDraws(jobId)!;
  const base = { book: serverRecord.book, revision: serverRecord.revision, invoices: {} };

  // Build a stale device queue containing an unhosted `record_customer_draw` followed by two legitimate supported edits.
  let stale: LocalDraws = localFromServer(jobId, base);
  const queuedRecord = enqueue(stale, {
    type: 'record_customer_draw',
    customerDrawId: 'stale-cd-1',
    sourceLineId: lineId,
    amountCents: 15_000,
    description: 'Stale unhosted customer draw',
    date: '2026-12-07',
    confirmedAvailableCents: serverRecord.book.lines.find((l) => l.lineId === lineId)!.approvedCents!,
    confirmedRevision: serverRecord.revision,
  }, () => 'req-stale-cd-1');
  assert.equal(queuedRecord.ok, true);
  stale = queuedRecord.record;

  // Simulate the 501 refusal that occurred before this fix, plus two later supported edits queued behind it.
  stale = applyRefused(markSending(stale, 100), 'req-stale-cd-1', {
    code: 'operation_not_hosted_yet',
    message: 'Operation draws.record_customer_draw is not enabled in the hosted workspace yet.',
  });
  const laterAmount = enqueue(stale, {
    type: 'set_line_amount',
    drawId: 'draw-1',
    lineId,
    currentCents: 42_500,
  }, () => 'req-later-amount');
  assert.equal(laterAmount.ok, true);
  stale = laterAmount.record;

  const laterNote = enqueue(stale, {
    type: 'set_line_note',
    drawId: 'draw-1',
    lineId,
    note: 'Preserve this later edit',
  }, () => 'req-later-note');
  assert.equal(laterNote.ok, true);
  stale = laterNote.record;
  fx.storage.save(stale);

  // 1. First load: stale refusal is NOT silently dropped; ResolutionStrip shows understandable wording + waiting edits.
  const firstMount = await mountHostedDraws(t, jobId);
  const panel1 = firstMount.container.querySelector('.sync-panel.is-refused');
  assert.ok(panel1, 'refusal panel must surface stale queued unsupported command');
  assert.match(panel1.textContent ?? '', /Stale unhosted customer draw/);
  assert.match(panel1.textContent ?? '', /Recording customer draws is not available in the hosted workspace yet/i);
  assert.match(panel1.textContent ?? '', /2 later edits are waiting behind this edit/i);
  assert.doesNotMatch(panel1.textContent ?? '', /Operation draws\.record_customer_draw/, 'should show plain user-facing message');
  // Server still untouched (nothing silently dropped or prematurely sent).
  assert.equal(fx.readDraws(jobId)!.revision, serverRecord.revision);
  await firstMount.unmount();

  // 2. Reload: stale refusal and waiting edits are still intact; click Drop this edit -> confirm -> later edits immediately save!
  const secondMount = await mountHostedDraws(t, jobId);
  const panel2 = secondMount.container.querySelector('.sync-panel.is-refused');
  assert.ok(panel2, 'refusal panel must survive reload until explicitly resolved');
  const dropBtn = [...panel2.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Drop this edit') as HTMLButtonElement | undefined;
  assert.ok(dropBtn);
  await act(async () => { dropBtn.click(); });
  await settle();
  const confirmDrop = [...panel2.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Drop this edit') as HTMLButtonElement | undefined;
  assert.ok(confirmDrop);
  await act(async () => { confirmDrop.click(); });
  await settle();

  // Both later pending supported edits committed cleanly to DO SQLite and queue is now synced!
  const afterDrop = fx.readDraws(jobId)!;
  assert.equal(afterDrop.revision, serverRecord.revision + 2, 'both later pending edits must commit after dropping stale head');
  const savedEntry = afterDrop.book.draws[0]!.entries.find((e) => e.lineId === lineId);
  assert.equal(savedEntry?.currentCents, 42_500);
  assert.equal(savedEntry?.note, 'Preserve this later edit');
  assert.equal(afterDrop.book.customerDraws ?? undefined, undefined, 'dropped unhosted customer draw must not be recorded');
  const persistedAfterDrop = peekDrawsDraft(jobId, window.localStorage);
  assert.ok(persistedAfterDrop && persistedAfterDrop !== 'unknown');
  assert.equal(persistedAfterDrop.saveState, 'synced');
  assert.equal(secondMount.container.querySelector('.sync-panel.is-refused'), null);
  await secondMount.unmount();
});

test('stale unsent queued customer draw with competing server revision preserves conflict resolution and later supported edits', async (t) => {
  const fx = await hostedFixture(t);
  const jobId = 'SYN-CD-CONFLICT';
  const { lineId } = await fx.seedAcceptedJob(jobId);

  const serverRecord = fx.readDraws(jobId)!;
  let stale: LocalDraws = localFromServer(jobId, { book: serverRecord.book, revision: serverRecord.revision, invoices: {} });
  const r1 = enqueue(stale, {
    type: 'record_customer_draw',
    customerDrawId: 'stale-cd-conflict',
    sourceLineId: lineId,
    amountCents: 10_000,
    description: 'Stale conflict customer draw',
    date: '2026-12-07',
    confirmedAvailableCents: serverRecord.book.lines.find((l) => l.lineId === lineId)!.approvedCents!,
    confirmedRevision: serverRecord.revision,
  }, () => 'req-cd-conflict');
  assert.equal(r1.ok, true);
  const r2 = enqueue(r1.record, {
    type: 'set_line_note',
    drawId: 'draw-1',
    lineId,
    note: 'Survives conflict and drop',
  }, () => 'req-note-conflict');
  assert.equal(r2.ok, true);
  fx.storage.save(r2.record);

  // Advance server revision elsewhere (competing save).
  const competing = await fx.callOp('draws.set_line_amount', {
    jobId, baseRevision: serverRecord.revision, requestId: 'req-compete-cd', drawId: 'draw-1', lineId, currentCents: 10_000,
  });
  assert.equal(competing.status, 200);

  const screen = await mountHostedDraws(t, jobId);
  const conflictPanel = screen.container.querySelector('.sync-panel.is-conflict');
  assert.ok(conflictPanel, 'conflict panel must appear when server moved ahead');

  // Choose Send my edits -> turns stale head customer draw into refusal while rebasing onto competing revision.
  const sendBtn = [...conflictPanel.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Send my edits') as HTMLButtonElement;
  await act(async () => { sendBtn.click(); });
  await settle();
  const confirmSend = [...conflictPanel.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Send my edits') as HTMLButtonElement;
  await act(async () => { confirmSend.click(); });
  await settle();

  const refusedPanel = screen.container.querySelector('.sync-panel.is-refused');
  assert.ok(refusedPanel, 'stale customer draw becomes refused after Send my edits');
  const dropBtn = [...refusedPanel.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Drop this edit') as HTMLButtonElement;
  await act(async () => { dropBtn.click(); });
  await settle();
  const confirmDrop = [...refusedPanel.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Drop this edit') as HTMLButtonElement;
  await act(async () => { confirmDrop.click(); });
  await settle();

  const final = fx.readDraws(jobId)!;
  assert.equal(final.revision, serverRecord.revision + 2);
  const entry = final.book.draws[0]!.entries.find((e) => e.lineId === lineId);
  assert.equal(entry?.currentCents, 10_000, 'competing server amount preserved');
  assert.equal(entry?.note, 'Survives conflict and drop', 'later pending note saved cleanly');
  await screen.unmount();
});

test('local Node API keeps Add customer draw, Record, and Reverse controls and behavior unchanged', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'local-customer-draws-ui-'));
  const store = createJobStore(dir);
  window.localStorage.clear();
  t.after(() => {
    window.localStorage.clear();
    rmSync(dir, { recursive: true, force: true });
  });

  const jobId = 'SYN-CD-LOCAL';
  const runLocal = (op: string, input: Record<string, unknown>) =>
    runLocalOperation(store, op, input, { kind: 'person' }, () => '2026-12-08T16:00:00.000Z', () => '2026-12-08', true);
  assert.equal(runLocal('job.create', { jobId, customerName: 'Local Customer', siteLabel: '10 Local St' }).ok, true);
  const s = runLocal('estimate.start', { jobId, baseRevision: 1, requestId: 'l-start' });
  assert.equal(s.ok, true);
  const startResult = (s as {
    ok: true;
    result: {
      revision: number;
      snapshot: {
        draft: {
          categories: Array<{ categoryId: string }>;
          items: Array<{ itemId: string; categoryId: string }>;
          lines: Array<{ lineId: string; itemId: string }>;
        };
      };
    };
  }).result;
  let localRev = startResult.revision;
  const localDraft = startResult.snapshot.draft;
  const keepLocalLine = localDraft.lines[0]!;
  for (let i = 1; i < localDraft.lines.length; i += 1) {
    const rm = runLocal('estimate.remove_line', { jobId, baseRevision: localRev, requestId: `l-rm-${i}`, lineId: localDraft.lines[i]!.lineId });
    assert.equal(rm.ok, true);
    localRev = (rm as { ok: true; result: { revision: number } }).result.revision;
  }
  for (const item of localDraft.items) {
    if (item.itemId !== keepLocalLine.itemId) {
      const rm = runLocal('estimate.remove_item', { jobId, baseRevision: localRev, requestId: `l-rmi-${item.itemId}`, itemId: item.itemId });
      assert.equal(rm.ok, true);
      localRev = (rm as { ok: true; result: { revision: number } }).result.revision;
    }
  }
  const keepLocalCat = localDraft.items.find((i) => i.itemId === keepLocalLine.itemId)!.categoryId;
  for (const cat of localDraft.categories) {
    if (cat.categoryId !== keepLocalCat) {
      const rm = runLocal('estimate.remove_category', { jobId, baseRevision: localRev, requestId: `l-rmc-${cat.categoryId}`, categoryId: cat.categoryId });
      assert.equal(rm.ok, true);
      localRev = (rm as { ok: true; result: { revision: number } }).result.revision;
    }
  }
  const localLineId = keepLocalLine.lineId;
  const q = runLocal('estimate.set_quantity', { jobId, baseRevision: localRev, requestId: 'l-qty', lineId: localLineId, quantity: 5 });
  assert.equal(q.ok, true);
  localRev = (q as { ok: true; result: { revision: number } }).result.revision;
  const mc = runLocal('estimate.set_manual_cost', { jobId, baseRevision: localRev, requestId: 'l-cost', lineId: localLineId, manualCostCents: 100_000 });
  assert.equal(mc.ok, true);
  localRev = (mc as { ok: true; result: { revision: number } }).result.revision;
  const tx = runLocal('estimate.set_tax_rate', { jobId, baseRevision: localRev, requestId: 'l-tax', taxRateBps: 0 });
  assert.equal(tx.ok, true);
  localRev = (tx as { ok: true; result: { revision: number } }).result.revision;
  const acc = runLocal('estimate.accept', { jobId, requestId: 'l-accept', estimateRevision: localRev, contingencyCents: 100_000 });
  assert.equal(acc.ok, true);
  assert.equal(runLocal('draws.create_draft', { jobId, baseRevision: 1, requestId: 'l-draft', drawId: 'draw-1' }).ok, true);

  // Mock local Node API routes: /api/auth/session -> 404, GET /api/operations -> full local catalog, POST /api/operations/<name> -> runLocal.
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const raw = String(url);
    if (raw === '/api/auth/session') return new Response(JSON.stringify({ error: 'unknown_route' }), { status: 404 });
    if (raw === '/api/operations' && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ operations: catalogView() }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (raw.startsWith('/api/operations/') && init?.method === 'POST') {
      const op = raw.replace('/api/operations/', '');
      const { input } = JSON.parse(String(init.body)) as { input: Record<string, unknown> };
      const answer = runLocal(op, input);
      return new Response(JSON.stringify(answer), { status: answer.ok ? 200 : 400, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  });

  const screen = await mountHostedDraws(t, jobId);
  const section = screen.container.querySelector('section[aria-label="Customer draws"]')!;
  const selector = section.querySelector('select[aria-label="Add customer draw from"]') as unknown as HTMLSelectElement | null;
  assert.ok(selector, 'local API must keep Add customer draw selector');
  assert.equal(section.querySelector('[data-customer-draws-unavailable]'), null, 'local API must not show hosted-unavailable message');

  // Open Add customer draw dialog, enter purchase, review, and confirm -> saves to local store.
  await act(async () => { setSelectValue(selector, `:${localLineId}`); });
  await settle();
  const dialog = screen.container.querySelector('dialog')!;
  assert.ok(dialog, 'Add customer draw dialog must open locally');
  const inputs = [...dialog.querySelectorAll('input')] as unknown as HTMLInputElement[];
  await act(async () => {
    setInputValue(inputs[0]!, '125.00');
    setInputValue(inputs[1]!, 'Local synthetic lumber');
    setInputValue(inputs[2]!, '2026-12-08');
  });
  await act(async () => {
    dialog.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  });
  await settle();

  const confirmDialog = screen.container.querySelector('dialog')!;
  assert.ok(confirmDialog && /Confirm customer draw/.test(confirmDialog.textContent ?? ''));
  await act(async () => {
    confirmDialog.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  });
  await settle();

  const savedBook = runLocal('draws.get_book', { jobId }) as { ok: true; result: { data: { book: { customerDraws?: Array<{ description: string; amountCents: number; reversal?: unknown }> } } } };
  assert.equal(savedBook.result.data.book.customerDraws?.length, 1);
  assert.equal(savedBook.result.data.book.customerDraws?.[0]?.amountCents, 12_500);
  assert.equal(savedBook.result.data.book.customerDraws?.[0]?.description, 'Local synthetic lumber');

  // Reverse button is offered locally and reverses cleanly.
  const reverseBtn = [...section.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Reverse') as HTMLButtonElement | undefined;
  assert.ok(reverseBtn, 'local API must keep Reverse button');
  await act(async () => { reverseBtn.click(); });
  await settle();
  const reverseDialog = screen.container.querySelector('dialog')!;
  assert.ok(reverseDialog && /Reverse customer draw/.test(reverseDialog.textContent ?? ''));
  await act(async () => {
    reverseDialog.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  });
  await settle();

  const reversedBook = runLocal('draws.get_book', { jobId }) as { ok: true; result: { data: { book: { customerDraws?: Array<{ reversal?: unknown }> } } } };
  assert.ok(reversedBook.result.data.book.customerDraws?.[0]?.reversal, 'local reversal must commit');
  await screen.unmount();
});
