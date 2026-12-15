import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement, useState, type ReactNode } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import { changeColour } from '../theme/editor.ts';
import { themePresets } from '../theme/presets.js';
import type { SavedTheme } from '../theme/theme.js';

const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
const { document } = window;
const browserGlobals = { window, document, IS_REACT_ACT_ENVIRONMENT: true };
let vite: ViteDevServer;
let createRoot: typeof import('react-dom/client').createRoot;

before(async () => {
  Object.assign(globalThis, browserGlobals);
  ({ createRoot } = await import('react-dom/client'));
  vite = await createServer({
    root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false, logLevel: 'silent',
    appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
});

after(async () => {
  await vite?.close();
  await window.close();
  for (const key of Object.keys(browserGlobals)) Reflect.deleteProperty(globalThis, key);
});

async function mount(t: TestContext, element: ReactNode) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  await act(async () => root.render(element));
  return container;
}

test('blurring invalid Window colour names the restored value and preserves the accepted draft', async (t) => {
  const { ThemeEditorRows } = await vite.ssrLoadModule('/src/theme/ThemeEditor.tsx') as typeof import('../theme/ThemeEditor.tsx');
  const neutral = themePresets.find(({ id }) => id === 'neutral')!;
  const initial: SavedTheme = { kind: 'diligent.theme', schema: 1, id: 'theme_000000000001', name: 'Synthetic', startedFrom: neutral.id,
    light: neutral.light, dark: neutral.dark };
  let renderedDraft = initial;
  function Editor() {
    const [draft, setDraft] = useState(initial);
    renderedDraft = draft;
    return createElement(ThemeEditorRows, {
      draft, form: 'light', rowVersion: 0,
      change(field, value) {
        const next = changeColour(draft, 'light', field, value);
        setDraft(next.theme);
        return next.error;
      },
    });
  }
  const container = await mount(t, createElement(Editor));
  const input = container.querySelector('#theme-seed-window-hex');
  assert.ok(input instanceof window.HTMLInputElement);
  const type = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  };
  input.focus();
  await type('#ededed');
  const accepted = renderedDraft;
  assert.equal(accepted.light.seeds.window, '#ededed');
  await type('#12');
  assert.equal(input.value, '#12');
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  assert.equal(container.querySelector('[role="alert"]'), null);
  await act(async () => input.blur());
  assert.equal(input.value, '#ededed');
  assert.equal(input.getAttribute('aria-invalid'), 'false');
  assert.equal(renderedDraft, accepted);
  assert.equal(container.querySelector('[role="alert"]')?.textContent,
    'Previous Window colour restored. Enter # and six hex digits.');
});

test('Backup offers manual retry after connection failures and starts exactly one named download', async (t) => {
  const { BackupSettings } = await vite.ssrLoadModule('/src/settings/BackupSettings.tsx') as typeof import('./BackupSettings.tsx');
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const interrupted = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
      controller.enqueue(Uint8Array.of(80, 75, 3, 4));
    },
  });
  const filename = 'projects-backup-20261212-120000.zip';
  const headers = { 'Content-Disposition': `attachment; filename="${filename}"`,
    'x-projects-backup-jobs': '1', 'x-projects-backup-files': '3' };
  const responses = [
    new TypeError('Synthetic fetch rejection'),
    new Response(null, { status: 502, headers: { 'Content-Type': 'text/plain' } }),
    new Response(interrupted, { headers }),
    new Response(new Uint8Array(1_200_000), { headers }),
    Response.json({ reason: 'The backup store is busy.' }, { status: 423 }),
    new Response('missing ZIP'),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    const response = responses.shift();
    assert.ok(response);
    if (response instanceof TypeError) throw response;
    return response;
  });
  const createURL = t.mock.method(URL, 'createObjectURL', (blob: Blob) => {
    assert.equal(blob.size, 1_200_000);
    return 'blob:synthetic-backup';
  });
  const handoffs: { name: string; url: string }[] = [];
  t.mock.method(window.HTMLAnchorElement.prototype, 'click', function (this: InstanceType<typeof window.HTMLAnchorElement>) {
    handoffs.push({ name: this.download, url: this.href });
  });
  const container = await mount(t, createElement(BackupSettings));
  const button = container.querySelector('button')!;
  assert.equal(button.textContent, 'Download backup');
  const retryMessage = 'Backup failed: Check your connection to Projects, then select Download backup again.';

  for (const requestCount of [1, 2]) {
    await act(async () => button.click());
    assert.equal(button.disabled, false);
    assert.equal(fetch.mock.callCount(), requestCount);
    assert.equal(createURL.mock.callCount(), 0);
    assert.deepEqual(handoffs, []);
    assert.equal(container.querySelector('[role="alert"]')?.textContent, retryMessage);
  }

  await act(async () => button.click());
  assert.equal(button.disabled, true);
  assert.equal(container.querySelector('[role="status"]')?.textContent, 'Making the backup…');
  await act(async () => stream.error(new TypeError('Synthetic body interruption')));
  assert.equal(button.disabled, false);
  assert.equal(fetch.mock.callCount(), 3);
  assert.deepEqual(handoffs, []);
  assert.equal(container.querySelector('[role="alert"]')?.textContent, retryMessage);

  await act(async () => button.click());
  assert.equal(container.querySelector('[role="status"]')?.textContent, 'Backup download started (1 job, 3 files, 1.2 MB).');
  assert.deepEqual(handoffs, [{ name: filename, url: 'blob:synthetic-backup' }]);
  await act(async () => button.click());
  assert.equal(container.querySelector('[role="alert"]')?.textContent, 'Backup failed: The backup store is busy.');
  await act(async () => button.click());
  assert.equal(container.querySelector('[role="alert"]')?.textContent, 'Backup failed: The local API did not return a backup ZIP.');
  assert.equal(button.disabled, false);
  assert.equal(fetch.mock.callCount(), 6);
  assert.equal(createURL.mock.callCount(), 1);
  assert.equal(handoffs.length, 1);
});
