import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer } from 'vite';
import { SHELL_LAYOUT_KEY } from './resize.ts';

async function mountShell(t: TestContext, helperOpen: boolean, width = 1000) {
  const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
  window.happyDOM.setViewport({ width, height: 900 });
  const { document } = window;
  const globals = {
    window, document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
    MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver,
    requestAnimationFrame: window.requestAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
  };
  Object.assign(globalThis, globals);
  window.localStorage.setItem(SHELL_LAYOUT_KEY, JSON.stringify({ sidebarWidth: 400, helperWidth: 420, collapsed: false }));
  // Supply layout measurements that Happy DOM does not calculate. The desktop navigation is a full-height sidebar.
  t.mock.method(window.HTMLElement.prototype, 'getBoundingClientRect', function (this: InstanceType<typeof window.HTMLElement>) {
    if (this.matches('.bar')) return new window.DOMRect(0, 0, 400, 876);
    if (this.matches('.view-head')) return new window.DOMRect(400, 0, 600, 36);
    if (this.matches('.job-tabs')) return new window.DOMRect(400, 36, 600, 32);
    return new window.DOMRect();
  });
  t.mock.method(window.HTMLElement.prototype, 'getClientRects', function (this: InstanceType<typeof window.HTMLElement>) {
    const hiddenAction = this.closest('.view-tail:not([data-open])') && !this.matches('[data-head-primary="phone"]');
    return hiddenAction ? [] : [new window.DOMRect(0, 0, 44, 44)];
  });
  const vite = await createServer({
    root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
  });
  const { createRoot } = await import('react-dom/client');
  const { AppShell } = await vite.ssrLoadModule('/src/shell/AppShell.tsx') as typeof import('./AppShell.tsx');
  const { HelperPane } = await vite.ssrLoadModule('/src/shell/HelperPane.tsx') as typeof import('./HelperPane.tsx');
  const root = createRoot(document.body as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => root.unmount());
    await vite.close();
    await window.close();
    for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
  });
  await act(async () => root.render(createElement(AppShell, {
    route: { name: width <= 600 ? 'schedule' : 'estimate', jobId: 'SYN-SHELL' }, jobId: 'SYN-SHELL', jobCount: 1,
    stage: { hasEstimate: true, accepted: true }, title: width <= 600 ? 'Schedule' : 'Estimate',
    actions: [
      createElement('button', { key: 'preview', type: 'button' }, 'Preview'),
      createElement('button', { key: 'sticky', type: 'button', 'data-head-primary': 'phone' }, 'Always visible'),
    ],
    children: createElement(HelperPane, { open: helperOpen, title: 'Line', onClose: () => {}, children: 'Line editor' }),
  })));
  return { window, document };
}

test('a wide saved sidebar and overlay helper leave the full Job tab strip above the pane', async (t) => {
  const { document } = await mountShell(t, true);
  const shell = document.querySelector<InstanceType<Window['HTMLElement']>>('.app-shell')!;
  assert.equal(shell.dataset.helperPlacement, 'over');
  assert.equal(shell.style.getPropertyValue('--sidebar-panel-width'), '400px');
  assert.equal(shell.style.getPropertyValue('--helper-panel-width'), '420px');
  assert.equal(document.querySelector('.helper-pane')!.hasAttribute('hidden'), false);
  assert.equal(document.querySelectorAll('.job-tabs .job-tab').length, 5);
  assert.equal(shell.style.getPropertyValue('--helper-chrome-bottom'), '68px');
});

test('the compact Estimate scrolls its work area below the navigation, header and tabs', async (t) => {
  const { window, document } = await mountShell(t, true, 768);
  const style = document.createElement('style');
  style.textContent = readFileSync(new URL('../design/ui.css', import.meta.url), 'utf8');
  document.head.append(style);

  const shell = document.querySelector('.app-shell[data-route="estimate"]')!;
  const main = shell.querySelector(':scope > .app-main')!;
  const work = main.querySelector(':scope > .app-content')!;
  assert.ok(shell.querySelector(':scope > .bar'));
  assert.ok(main.querySelector(':scope > .view-head'));
  assert.ok(main.querySelector(':scope > .job-tabs'));
  assert.equal(window.getComputedStyle(work).overflow, 'auto', 'the worksheet owns scrolling');
  assert.equal(Number.parseFloat(window.getComputedStyle(work).minHeight), 0, 'the worksheet can shrink into the available room');
  assert.equal(window.getComputedStyle(main).flexDirection, 'column');
  assert.equal(window.getComputedStyle(shell).gridTemplateRows, 'auto minmax(0, 1fr)');
});

test('More dismisses from a Job tab after its last action and respects an already consumed Escape', async (t) => {
  const { window, document } = await mountShell(t, false);
  const more = document.querySelector<InstanceType<typeof window.HTMLButtonElement>>('button.view-more')!;
  const tail = document.getElementById(more.getAttribute('aria-controls')!)!;
  const tab = document.querySelector<InstanceType<typeof window.HTMLAnchorElement>>('a.job-tab[data-nav="job"]')!;
  await act(async () => {
    // The desktop fit observer normally marks a compact header from real widths.
    more.closest('.view-head')!.setAttribute('data-compact', '');
    more.focus();
    more.click();
    tail.querySelector('button')!.focus();
    // Happy DOM does not perform the browser's default Tab traversal.
    tab.focus();
  });
  assert.equal(document.activeElement, tab);
  assert.equal(more.getAttribute('aria-expanded'), 'true');
  const consume = (event: InstanceType<typeof window.Event>) => event.preventDefault();
  tab.addEventListener('keydown', consume, { once: true });
  const escape = () => act(async () => tab.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  await escape();
  assert.equal(more.getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement, tab);
  await escape();
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, more);
});

test('compact More returns Escape focus even when the action stays visible in the header', async (t) => {
  const { window, document } = await mountShell(t, false);
  const more = document.querySelector<InstanceType<typeof window.HTMLButtonElement>>('button.view-more')!;
  const tail = document.getElementById(more.getAttribute('aria-controls')!)!;
  const action = tail.querySelector<InstanceType<typeof window.HTMLButtonElement>>('[data-head-primary]')!;
  let activations = 0;
  action.addEventListener('click', () => { activations++; });
  await act(async () => {
    more.closest('.view-head')!.setAttribute('data-compact', '');
    more.focus();
    more.click();
    action.focus();
  });
  await act(async () => action.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  assert.equal(action.getClientRects().length, 1);
  assert.equal(document.activeElement?.getAttribute('aria-label'), 'More');
  assert.equal(activations, 0);
});

test('phone More action dismissal and external or nested Escape preserve deliberate focus', async (t) => {
  const { window, document } = await mountShell(t, false, 390);
  const more = document.querySelector<InstanceType<typeof window.HTMLButtonElement>>('button.view-more')!;
  const tail = document.getElementById(more.getAttribute('aria-controls')!)!;
  const [hidden, sticky] = tail.querySelectorAll<InstanceType<typeof window.HTMLButtonElement>>('button');
  const job = document.querySelector<InstanceType<typeof window.HTMLAnchorElement>>('a.job-tab[data-nav="job"]')!;
  const openAt = (control: InstanceType<typeof window.HTMLElement>) => act(async () => {
    more.click();
    control.focus();
  });
  const escapeAt = (control: InstanceType<typeof window.HTMLElement>) => act(async () => {
    control.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  await openAt(hidden);
  await escapeAt(hidden);
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, more);

  await openAt(hidden);
  await act(async () => hidden.click());
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, more);

  await openAt(sticky);
  await act(async () => sticky.click());
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, sticky);

  await openAt(hidden);
  job.focus();
  await escapeAt(job);
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, job);

  await openAt(hidden);
  const dialog = document.createElement('dialog');
  dialog.setAttribute('open', '');
  document.body.append(dialog);
  await escapeAt(hidden);
  assert.equal(more.getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement, hidden);
});
