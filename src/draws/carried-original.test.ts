// A Draw carried from earlier records shows its filed originals in the Packet view, read through the real
// draws.read_history_original answer, and never a packet Projects made. A missing original shows the server's exact
// refusal. Synthetic job "Cedar" only, in a disposable store.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import { cedarEstimateImport, cedarGrossHistory, cedarHistory, cedarJobId, files, grossOnlyFiles } from '../../checks/history-transfer-fixture.ts';
import { drawsStoreFor } from '../../server/draws-store.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation, type OperationAnswer } from '../../server/operations.ts';
import type { DrawBook } from './model.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
const document = window.document;
const browserGlobals = { window, document, IS_REACT_ACT_ENVIRONMENT: true };
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

let vite: ViteDevServer;
let createRoot: typeof import('react-dom/client').createRoot;
let PacketView: typeof import('./PacketView.tsx').PacketView;

before(async () => {
  Object.assign(globalThis, browserGlobals);
  ({ createRoot } = await import('react-dom/client'));
  vite = await createServer({
    root, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ PacketView } = await vite.ssrLoadModule('/src/draws/PacketView.tsx'));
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

/** A disposable store holding the transferred synthetic Cedar book, and a fetch that answers through the real catalog. */
function seed(t: TestContext, history: Record<string, any> = cedarHistory(), kept: readonly (keyof typeof files)[] = Object.keys(files)) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-carried-original-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const run = (name: string, input: Record<string, unknown>) =>
    runOperation(store, name, input, { kind: 'agent', label: 'Synthetic transfer agent' }, () => '2026-12-06T12:00:00.000Z', () => '2026-12-06', true);
  const revision = ok(run('estimate.import', cedarEstimateImport())).revision as number;
  for (const file of kept.map((name) => files[name]!)) {
    ok(run('draws.keep_history_original', { jobId: cedarJobId, sha256: file.document.sha256, byteLength: file.document.byteLength, documentBase64: file.bytes.toString('base64') }));
  }
  const reviewedDigest = ok(run('draws.check_history', { jobId: cedarJobId, expectedEstimateRevision: revision, history })).historyDigest;
  ok(run('draws.import_history', { jobId: cedarJobId, requestId: 'import-1', expectedEstimateRevision: revision, reviewedDigest, history }));
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const name = String(url).replace('/api/operations/', '');
    calls.push(name);
    const body = JSON.parse(String(init?.body)) as { input: Record<string, unknown> };
    return new Response(JSON.stringify(run(name, body.input)), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  return { directory, book: drawsStoreFor(store).read(cedarJobId)!.book as DrawBook, calls };
}

async function render(t: TestContext, book: DrawBook, drawId: string) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const rootNode = createRoot(host as unknown as Element);
  t.after(async () => {
    await act(async () => { rootNode.unmount(); });
    host.remove();
  });
  const draw = book.draws.find((entry) => entry.drawId === drawId)!;
  await act(async () => { rootNode.render(createElement(PacketView, { book, draw })); });
  return host;
}

async function press(host: { querySelectorAll(selector: string): Iterable<unknown> }, label: string) {
  const button = [...host.querySelectorAll('button')].find((entry) => (entry as { getAttribute(name: string): string | null }).getAttribute('aria-label') === label) as { click(): void } | undefined;
  assert.ok(button, `button ${label}`);
  await act(async () => {
    button.click();
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

test('a carried Draw’s Packet view lists its filed originals newest first and opens the exact bytes', async (t) => {
  const { book, calls } = seed(t);
  const shown: Blob[] = [];
  t.mock.method(URL, 'createObjectURL', (blob: Blob) => { shown.push(blob); return 'blob:carried'; });
  t.mock.method(URL, 'revokeObjectURL', () => undefined);
  const opened = t.mock.method(window, 'open', () => null);
  const host = await render(t, book, 'draw-3');

  const text = host.textContent ?? '';
  assert.match(text, /Draw 3 was submitted 11\/15\/2026 and carried from earlier records\./);
  assert.match(text, /does not make a packet or invoice for it/);
  assert.equal(host.querySelector('.paper-preview'), null, 'no Projects-made packet is drawn');
  assert.ok(![...host.querySelectorAll('button')].some((button) => button.textContent === 'Download PDF'), 'no regenerated packet download');
  const rows = [...host.querySelectorAll('.draws-carried-files > li')].map((row) => row.textContent);
  assert.equal(rows.length, 3);
  assert.match(rows[0]!, /As submitted.*11\/15\/2026.*\$7,240\.00.*cedar-d3\.pdf/);
  assert.match(rows[1]!, /Earlier version.*11\/10\/2026.*cedar-d3-v2\.pdf/);
  assert.match(rows[2]!, /Earlier version.*11\/5\/2026.*cedar-d3-v1\.pdf/);

  await press(host, 'Open cedar-d3-v2.pdf');
  assert.deepEqual(calls, ['draws.read_history_original']);
  assert.equal(opened.mock.callCount(), 1);
  assert.equal(shown.length, 1);
  assert.equal(shown[0]!.type, 'application/pdf');
  assert.equal(sha(new Uint8Array(await shown[0]!.arrayBuffer())), files['d3-v2']!.document.sha256);
  assert.equal(host.querySelector('[role="alert"]'), null);
});

test('a missing filed original shows the server’s exact refusal and nothing is opened', async (t) => {
  const { directory, book } = seed(t);
  unlinkSync(join(directory, 'bill-documents', cedarJobId, files.d1!.document.sha256));
  t.mock.method(URL, 'createObjectURL', () => assert.fail('a missing original must not be shown'));
  const opened = t.mock.method(window, 'open', () => null);
  const host = await render(t, book, 'draw-1');
  await press(host, 'Download cedar-d1.pdf');
  assert.equal(host.querySelector('[role="alert"]')?.textContent, 'The filed original cedar-d1.pdf of Draw 1 is not stored. Restore it from a backup.');
  assert.equal(opened.mock.callCount(), 0);
});

test('a Draw carried without its original says so, offers nothing to open, and states its missing tax split', async (t) => {
  const { book, calls } = seed(t, cedarGrossHistory(), grossOnlyFiles);
  t.mock.method(URL, 'createObjectURL', () => assert.fail('no substitute file is shown'));
  const first = await render(t, book, 'draw-1');
  const text = first.textContent ?? '';
  assert.match(text, /The source records hold no original for this submission, so none is shown/);
  assert.match(text, /Its tax split was not stated in the source records; only its total is carried\./);
  const rows = [...first.querySelectorAll('.draws-carried-files > li')].map((row) => row.textContent);
  assert.deepEqual(rows, ['As submitted9/15/2026 · $5,799.00No original in the source records · synthetic-rev-d1']);
  assert.equal(first.querySelectorAll('button').length, 0, 'nothing to open or download');
  assert.equal(first.querySelector('.paper-preview'), null, 'no Projects-made packet is drawn');

  // Draw 2: its filed original still opens; its earlier version without a file is listed and marked.
  const second = await render(t, book, 'draw-2');
  const listed = [...second.querySelectorAll('.draws-carried-files > li')].map((row) => row.textContent);
  assert.match(listed[0]!, /As submitted.*cedar-d2\.pdf/);
  assert.equal(listed[1], 'Earlier version10/10/2026 · $7,800.00No original in the source records · synthetic-rev-d2-v1');
  assert.deepEqual([...second.querySelectorAll('button')].map((button) => button.getAttribute('aria-label')), ['Open cedar-d2.pdf', 'Download cedar-d2.pdf']);
  assert.match(second.textContent ?? '', /Its tax split was not stated/);
  assert.deepEqual(calls, []);
});
