import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window, type HTMLButtonElement, type HTMLInputElement } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import { drawsStoreFor } from '../../server/draws-store.ts';
import { createJobStore } from '../../server/job-store.ts';
import { httpStatus, runOperation } from '../../server/operations.ts';
import { setQuantity } from '../estimate/model.ts';
import type { Actor } from '../jobs/revision.ts';

// The Accept estimate dialog on a held Draws file: the 423 draws_save_busy answer committed nothing, so the unchanged
// acceptance keeps its request ID for the retry, while a changed input still starts a new one.

const root = fileURLToPath(new URL('../..', import.meta.url));
const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
const document = window.document;
const browserGlobals = { window, document, IS_REACT_ACT_ENVIRONMENT: true };
let vite: ViteDevServer;
let createRoot: typeof import('react-dom/client').createRoot;
let AcceptEstimateAction: typeof import('./AcceptEstimateDialog.tsx').AcceptEstimateAction;

before(async () => {
  Object.assign(globalThis, browserGlobals);
  ({ createRoot } = await import('react-dom/client'));
  vite = await createServer({
    root, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ AcceptEstimateAction } = await vite.ssrLoadModule('/src/ui/AcceptEstimateDialog.tsx'));
});

after(async () => {
  await vite?.close();
  await window.close();
  for (const key of Object.keys(browserGlobals)) Reflect.deleteProperty(globalThis, key);
});

const jobId = 'synthetic-accept-job';
const agent: Actor = { kind: 'agent', label: 'Synthetic setup' };

async function mountDialog(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-accept-retry-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const setup = (name: string, input: Record<string, unknown>) => {
    const answer = runOperation(store, name, { jobId, ...input }, agent);
    assert.ok(answer.ok, JSON.stringify(answer));
  };
  setup('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' });
  setup('estimate.start', { baseRevision: 1, requestId: 'start' });
  const { snapshot } = store.readJob(jobId)!;
  assert.equal(store.submit(jobId, { baseRevision: 2, opId: 'price', snapshot: { ...snapshot, draft: { ...setQuantity(snapshot.draft!, 'exterior-doors', 3), taxRateBps: 0 } } }).status, 'accepted');

  const realRename = fs.renameSync;
  const hold = { held: false, attempts: 0 };
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (hold.held && String(to) === join(directory, 'draws.json')) {
      hold.attempts += 1;
      throw Object.assign(new Error('synthetic EBUSY'), { code: 'EBUSY' });
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  const sent: { requestId: string; contingencyCents: unknown; status: number; code: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    assert.equal(String(url), '/api/operations/estimate.accept');
    const { input, actor } = JSON.parse(String(options?.body)) as { input: Record<string, unknown>; actor: Actor };
    const answer = runOperation(store, 'estimate.accept', input, actor);
    sent.push({ requestId: String(input.requestId), contingencyCents: input.contingencyCents, status: httpStatus(answer), code: answer.ok ? null : answer.error.code });
    return new Response(JSON.stringify(answer), { status: httpStatus(answer) });
  });

  const container = document.createElement('div');
  document.body.append(container);
  const app = createRoot(container as unknown as HTMLElement);
  let accepted = 0;
  t.after(async () => {
    await act(async () => app.unmount());
    container.remove();
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  await act(async () => app.render(createElement(AcceptEstimateAction, {
    jobId, blocked: null, estimateRevision: 3, lines: [], onAccepted: () => { accepted += 1; },
  })));

  const button = (label: string) => {
    const found = [...container.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === label);
    assert.ok(found, label);
    return found;
  };
  const submit = async () => {
    const form = container.querySelector('form');
    assert.ok(form);
    await act(async () => { form.requestSubmit(); });
  };
  const type = async (text: string) => {
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Approved Contingency"]');
    assert.ok(input);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter!.call(input, text);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  };
  return {
    hold, sent, button, submit, type, store,
    alert: () => container.querySelector('[role="alert"]')?.textContent ?? null,
    accepted: () => accepted,
    open: async () => act(async () => button('Accept estimate').click()),
  };
}

test('a held Draws file keeps the unchanged acceptance request ID for the retry, which accepts once', async (t) => {
  const dialog = await mountDialog(t);
  await dialog.open();
  await dialog.type('500.00');
  await dialog.submit(); // Continue to the confirm step.
  dialog.hold.held = true;
  await dialog.submit();
  assert.equal(dialog.alert(), 'The Draw book change was not saved because another program is still using the Draws file. The Draw book is unchanged. Send the same change again shortly.');
  await dialog.submit();
  assert.equal(dialog.hold.attempts, 10);
  assert.equal(drawsStoreFor(dialog.store).read(jobId), null, 'nothing committed');

  dialog.hold.held = false;
  await dialog.submit();
  assert.equal(dialog.accepted(), 1);
  assert.deepEqual(dialog.sent.map(({ status, code }) => [status, code]), [[423, 'draws_save_busy'], [423, 'draws_save_busy'], [200, null]]);
  const ids = new Set(dialog.sent.map(({ requestId }) => requestId));
  assert.equal(ids.size, 1, 'one request ID across both refusals and the accepted retry');
  const book = drawsStoreFor(dialog.store).read(jobId)!;
  assert.deepEqual([book.revision, book.history.map((entry) => entry.requestId), book.book.contingency.fundedCents], [1, [...ids], 50_000]);
});

test('after a held Draws file, a changed Contingency still starts a new request ID and only the changed acceptance commits', async (t) => {
  const dialog = await mountDialog(t);
  await dialog.open();
  await dialog.type('500.00');
  await dialog.submit();
  dialog.hold.held = true;
  await dialog.submit();
  assert.match(dialog.alert() ?? '', /^The Draw book change was not saved/);
  await dialog.submit(); // Rapid repeat on the same values keeps the same ID.
  await act(async () => dialog.button('Back').click());
  await dialog.type('750.00');
  await dialog.submit();
  dialog.hold.held = false;
  await dialog.submit();
  assert.equal(dialog.accepted(), 1);
  const [first, repeat, changed] = dialog.sent;
  assert.equal(first!.requestId, repeat!.requestId);
  assert.notEqual(changed!.requestId, first!.requestId, 'a changed input is a new request');
  assert.deepEqual(dialog.sent.map(({ contingencyCents, code }) => [contingencyCents, code]), [[50_000, 'draws_save_busy'], [50_000, 'draws_save_busy'], [75_000, null]]);
  const book = drawsStoreFor(dialog.store).read(jobId)!;
  assert.deepEqual([book.history.map((entry) => entry.requestId), book.book.contingency.fundedCents], [[changed!.requestId], 75_000]);
});
