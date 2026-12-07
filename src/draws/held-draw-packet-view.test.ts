// Held Draw Packet view guard: when a persisted Draw book carries `transfer.billingHold`, the Draws Packet view
// (standalone PacketView and inside the assembled DrawsScreen) must display the billing-held note and must never
// render a working Draw packet preview, offer Download PDF, or fetch profile/wording to build one. Carried originals
// and unheld working drafts keep their existing behavior. Synthetic fixtures only.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import { cedarEstimateImport, cedarHistory, cedarJobId, files } from '../../checks/history-transfer-fixture.ts';
import { sampleBusiness } from '../../checks/paper-fixture.ts';
import { drawsStoreFor } from '../../server/draws-store.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation, type OperationAnswer } from '../../server/operations.ts';
import type { DrawBook } from './model.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
const document = window.document;
const browserGlobals = {
  window, document, location: window.location, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, HTMLElement: window.HTMLElement,
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  getComputedStyle: window.getComputedStyle.bind(window), matchMedia: window.matchMedia.bind(window),
};

let vite: ViteDevServer;
let createRoot: typeof import('react-dom/client').createRoot;
let PacketView: typeof import('./PacketView.tsx').PacketView;
let DrawsScreen: typeof import('./DrawsScreen.tsx').DrawsScreen;

before(async () => {
  Object.assign(globalThis, browserGlobals);
  ({ createRoot } = await import('react-dom/client'));
  vite = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ PacketView } = await vite.ssrLoadModule('/src/draws/PacketView.tsx'));
  ({ DrawsScreen } = await vite.ssrLoadModule('/src/draws/DrawsScreen.tsx'));
});

after(async () => {
  await vite?.close();
  await window.close();
  for (const key of Object.keys(browserGlobals)) Reflect.deleteProperty(globalThis, key);
});

function ok(answer: OperationAnswer) {
  if (!answer.ok) assert.fail(`${answer.operation} refused ${answer.error.code}: ${answer.error.message}`);
  return answer.result as Record<string, any>;
}

function seedBook(t: TestContext, held: boolean) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-held-packet-view-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const run = (name: string, input: Record<string, unknown>) =>
    runOperation(store, name, input, { kind: 'agent', label: 'Synthetic packet view test' }, () => '2026-12-07T12:00:00.000Z', () => '2026-12-07', true);
  ok(run('billing.update_settings', { baseRevision: 1, requestId: 'settings-1', business: sampleBusiness }));
  const revision = ok(run('estimate.import', cedarEstimateImport())).revision as number;
  for (const file of Object.values(files)) {
    ok(run('draws.keep_history_original', {
      jobId: cedarJobId,
      sha256: file.document.sha256,
      byteLength: file.document.byteLength,
      documentBase64: file.bytes.toString('base64'),
    }));
  }
  const history = cedarHistory();
  const reviewedDigest = ok(run('draws.check_history', { jobId: cedarJobId, expectedEstimateRevision: revision, history })).historyDigest;
  ok(run('draws.import_history', { jobId: cedarJobId, requestId: 'import-1', expectedEstimateRevision: revision, reviewedDigest, history }));
  const book = structuredClone(drawsStoreFor(store).read(cedarJobId)!.book) as DrawBook;
  if (held) {
    book.transfer = {
      ...book.transfer!,
      billingHold: { reason: 'contract_and_funding_basis_pending', at: '2026-12-07T12:00:00.000Z' },
    };
  }
  return { book, run };
}

async function waitFor(predicate: () => boolean, label: () => string) {
  for (let i = 0; i < 60; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }
  assert.fail(`Timed out waiting for ${label()}`);
}

test('PacketView shows the billing-held note for a held draft without fetching profile, drawing a preview, or offering Download PDF', async (t) => {
  const { book } = seedBook(t, true);
  const draft = book.draws.find((entry) => entry.drawId === 'draw-4')!;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0]) => {
    calls.push(String(url));
    assert.fail(`held draft PacketView must not fetch ${String(url)}`);
  });

  const host = document.createElement('div');
  document.body.appendChild(host);
  const rootNode = createRoot(host as unknown as Element);
  t.after(async () => {
    await act(async () => { rootNode.unmount(); });
    host.remove();
  });

  await act(async () => {
    rootNode.render(createElement(PacketView, { book, draw: draft }));
  });

  const note = host.querySelector('[role="note"]');
  assert.ok(note, 'renders billing-held note');
  assert.match(note.textContent ?? '', /Billing on this job is held until a contract and funding basis is approved, so no packet is prepared for this draft\./);
  assert.equal(host.querySelector('.paper-preview'), null, 'must not render a working Draw packet preview');
  assert.equal([...host.querySelectorAll('button')].some((button) => button.textContent === 'Download PDF'), false, 'must not offer Download PDF');
  assert.deepEqual(calls, []);
});

test('DrawsScreen shows no working packet for a held draft and preserves carried source originals for submitted Draws', async (t) => {
  const { book } = seedBook(t, true);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0]) => {
    calls.push(String(url));
    assert.fail(`held draft Packet view in DrawsScreen must not fetch ${String(url)}`);
  });

  const host = document.createElement('div');
  document.body.appendChild(host);
  const rootNode = createRoot(host as unknown as Element);
  t.after(async () => {
    await act(async () => { rootNode.unmount(); });
    host.remove();
  });

  await act(async () => {
    rootNode.render(createElement(DrawsScreen, { initialBook: book, initialDrawId: 'draw-4' }));
  });
  const packetButton = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Packet') as { click(): void } | undefined;
  assert.ok(packetButton, 'Packet toggle button is present');
  await act(async () => { packetButton.click(); });

  assert.match(host.querySelector('[role="note"]')?.textContent ?? '', /Billing on this job is held until a contract and funding basis is approved, so no packet is prepared for this draft\./);
  assert.equal(host.querySelector('.paper-preview'), null, 'assembled DrawsScreen renders no held working packet');
  assert.equal([...host.querySelectorAll('button')].some((button) => button.textContent === 'Download PDF'), false, 'assembled DrawsScreen offers no Download PDF on held draft');
  assert.deepEqual(calls, []);

  // Carried issued Draw 1 on the same held book still displays its filed original view
  await act(async () => {
    rootNode.render(createElement(PacketView, { book, draw: book.draws.find((entry) => entry.drawId === 'draw-1')! }));
  });
  assert.match(host.textContent ?? '', /cedar-d1\.pdf/);
  assert.ok([...host.querySelectorAll('button')].some((button) => button.getAttribute('aria-label') === 'Open cedar-d1.pdf'));
});

test('PacketView preserves unheld working draft preview and Download PDF button', async (t) => {
  const { book, run } = seedBook(t, false);
  const draft = book.draws.find((entry) => entry.drawId === 'draw-4')!;
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const name = String(url).replace(/^\/api\/operations\//, '');
    const body = JSON.parse(String(init?.body)) as { input?: Record<string, unknown> };
    return new Response(JSON.stringify(run(name, body.input ?? {})), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  const host = document.createElement('div');
  document.body.appendChild(host);
  const rootNode = createRoot(host as unknown as Element);
  t.after(async () => {
    await act(async () => { rootNode.unmount(); });
    host.remove();
  });

  await act(async () => {
    rootNode.render(createElement(PacketView, { book, draw: draft }));
  });
  await waitFor(() => host.querySelectorAll('.paper-preview svg').length > 0, () => `unheld draft preview (${host.textContent ?? ''})`);

  assert.equal(host.querySelector('[role="note"]'), null);
  assert.ok(host.querySelectorAll('.paper-preview svg').length > 0, 'unheld draft renders packet preview');
  assert.equal([...host.querySelectorAll('button')].some((button) => button.textContent === 'Download PDF'), true, 'unheld draft offers Download PDF');
});
