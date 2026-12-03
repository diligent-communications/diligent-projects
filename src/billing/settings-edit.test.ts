import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window, type HTMLButtonElement, type HTMLInputElement } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import { createJobStore } from '../../server/job-store.ts';
import { httpStatus, runOperation } from '../../server/operations.ts';
import type { Actor } from '../jobs/revision.ts';
import { settingsModel } from '../settings/sections.ts';
import { createBillingWriter, type SettingsView } from './http-transport.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
const document = window.document;
const browserGlobals = { window, document, IS_REACT_ACT_ENVIRONMENT: true };
let vite: ViteDevServer;
let createRoot: typeof import('react-dom/client').createRoot;
let BillingSettings: typeof import('./SettingsScreen.tsx').BillingSettings;

before(async () => {
  Object.assign(globalThis, browserGlobals);
  ({ createRoot } = await import('react-dom/client'));
  vite = await createServer({
    root, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ BillingSettings } = await vite.ssrLoadModule('/src/billing/SettingsScreen.tsx'));
});

after(async () => {
  await vite?.close();
  await window.close();
  for (const key of Object.keys(browserGlobals)) Reflect.deleteProperty(globalThis, key);
});

const agent: Actor = { kind: 'agent', label: 'Synthetic CLI' };
const numberRow = 'contractor-registration-number';
const amountRow = 'contractor-bond-or-deposit';
const dateRow = 'contractor-registration-expiration';

async function mountSettings(t: TestContext, business: Partial<SettingsView['business']>) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-settings-edit-'));
  const store = createJobStore(directory);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let personWrites = 0;
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const name = String(url).match(/^\/api\/operations\/(billing\.(?:get_settings|update_settings))$/)?.[1];
    assert.ok(name);
    const { input, actor } = JSON.parse(String(options?.body)) as { input: Record<string, unknown>; actor: Actor };
    if (name === 'billing.update_settings') personWrites += 1;
    const answer = runOperation(store, name, input, actor);
    return new Response(JSON.stringify(answer), { status: httpStatus(answer) });
  });
  function read() {
    const answer = runOperation(store, 'billing.get_settings', {}, agent);
    assert.ok(answer.ok);
    return answer.result as SettingsView;
  }
  function externalWrite(patch: Partial<SettingsView['business']>, requestId: string) {
    const answer = runOperation(store, 'billing.update_settings', { baseRevision: read().revision, requestId, business: patch }, agent);
    assert.ok(answer.ok, JSON.stringify(answer));
    return read();
  }
  externalWrite(business, 'synthetic-seed');

  const container = document.createElement('div');
  document.body.append(container);
  const app = createRoot(container as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => app.unmount());
    container.remove();
  });
  const section = settingsModel('business').current;
  assert.equal(section.id, 'business');
  await act(async () => app.render(createElement(BillingSettings, { section, send: createBillingWriter() })));

  function row(id: string) {
    const element = container.querySelector(`[data-setting="${id}"]`);
    assert.ok(element, id);
    return element;
  }
  function input(id: string) {
    const element = row(id).querySelector<HTMLInputElement>('input');
    assert.ok(element, id);
    return element;
  }
  async function type(id: string, text: string) {
    await act(async () => {
      // Use the native setter so React sees the value change on the input event.
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      assert.ok(setter);
      setter.call(input(id), text);
      input(id).dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  }
  async function click(id: string, label: string) {
    const button = [...row(id).querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === label);
    assert.ok(button && !button.disabled, `${id} should offer ${label}`);
    await act(async () => button.click());
  }
  function error(id: string) {
    return row(id).querySelector('[role="alert"]')?.textContent;
  }
  async function refreshThroughDate() {
    await type(dateRow, '2028-02-29');
    await click(dateRow, 'Save');
    assert.ok(error(dateRow), 'different row received the stale revision refusal');
    await click(dateRow, 'Revert');
    assert.equal(error(dateRow), undefined);
    assert.equal(input(dateRow).value, '');
  }
  return { read, externalWrite, type, click, input, error, refreshThroughDate, personWrites: () => personWrites };
}

test('saving a dirty bond after another Settings row refreshes cannot overwrite the newer bond', async (t) => {
  const app = await mountSettings(t, { contractorBondOrDepositCents: 10000 });
  await app.type(amountRow, '150.00');
  const newer = app.externalWrite({ contractorBondOrDepositCents: 20000 }, 'synthetic-newer-bond');
  await app.refreshThroughDate();
  assert.equal(app.input(amountRow).value, '150.00');
  await app.click(amountRow, 'Save');
  assert.equal(app.personWrites(), 1, 'only the stale date request was sent');
  assert.equal(app.read().revision, newer.revision);
  assert.equal(app.read().business.contractorBondOrDepositCents, 20000);
  assert.equal(app.input(amountRow).value, '150.00');
  assert.match(app.error(amountRow) ?? '', /changed elsewhere.*Revert/);
  await app.click(amountRow, 'Revert');
  assert.equal(app.input(amountRow).value, '$200.00');
  assert.equal(app.error(amountRow), undefined);
});

test('clearing a dirty registration that started empty shows its conflict after another row refreshes', async (t) => {
  const app = await mountSettings(t, {});
  assert.equal(app.input(numberRow).value, '');
  await app.type(numberRow, 'SYN-DRAFT');
  const newer = app.externalWrite({ contractorRegistrationNumber: 'SYN-EXTERNAL' }, 'synthetic-newer-number');
  await app.refreshThroughDate();
  assert.equal(app.input(numberRow).value, 'SYN-DRAFT');
  await app.type(numberRow, '');
  await app.click(numberRow, 'Clear');
  assert.equal(app.personWrites(), 1, 'only the stale date request was sent');
  assert.equal(app.read().revision, newer.revision);
  assert.equal(app.read().business.contractorRegistrationNumber, 'SYN-EXTERNAL');
  assert.equal(app.input(numberRow).value, '');
  assert.match(app.error(numberRow) ?? '', /changed elsewhere.*Revert/);
  await app.click(numberRow, 'Revert');
  assert.equal(app.input(numberRow).value, 'SYN-EXTERNAL');
  assert.equal(app.error(numberRow), undefined);
  await app.type(numberRow, '');
  await app.click(numberRow, 'Clear');
  assert.equal(app.read().business.contractorRegistrationNumber, null, 'clear works after reviewing the newer value');
  assert.equal(app.read().revision, newer.revision + 1);
});
