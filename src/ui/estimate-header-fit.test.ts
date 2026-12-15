import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window, type HTMLInputElement } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer } from 'vite';
import { deriveDraft, freezeTemplate, readEstimateDraft, type EstimateDraft, type EstimateTemplate } from '../estimate/model.ts';

test('Estimate rates have one edit path, keep refused text and return focus on Revert, Escape and Save', async (t) => {
  const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
  window.happyDOM.setViewport({ width: 768, height: 900 });
  const { document } = window;
  const globals = {
    window, document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
    ResizeObserver: window.ResizeObserver, MutationObserver: window.MutationObserver,
    requestAnimationFrame: window.requestAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
  };
  Object.assign(globalThis, globals);
  // The real header measures its content to choose the compact layout. Happy DOM has no box layout.
  t.mock.getter(window.HTMLElement.prototype, 'clientWidth', function (this: InstanceType<typeof window.HTMLElement>) {
    return this.matches('.view-head') ? 753 : 0;
  });
  t.mock.getter(window.Element.prototype, 'scrollWidth', function (this: InstanceType<typeof window.Element>) {
    return this.matches('.view-head') ? 940 : 0;
  });
  t.mock.method(window.HTMLElement.prototype, 'getClientRects', function (this: InstanceType<typeof window.HTMLElement>) {
    // In the compact header the rate editor is visible only while More is open.
    return this.closest('.view-tail:not([data-open])') ? [] : [new window.DOMRect(0, 0, 44, 28)];
  });
  const style = document.createElement('style');
  style.textContent = readFileSync(new URL('../design/ui.css', import.meta.url), 'utf8').replace(/^@import .+;$/gm, '');
  document.head.append(style);
  const vite = await createServer({
    root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
  });
  const { createRoot } = await import('react-dom/client');
  const { EstimateHeaderFacts } = await vite.ssrLoadModule('/src/ui/EstimateScreen.tsx') as typeof import('./EstimateScreen.tsx');
  const { AppShell } = await vite.ssrLoadModule('/src/shell/AppShell.tsx') as typeof import('../shell/AppShell.tsx');
  const root = createRoot(document.body as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => root.unmount());
    await vite.close();
    await window.close();
    for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
  });

  const template = freezeTemplate(JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate);
  const initial = deriveDraft(template, 'SYN-RATES');
  let draft: EstimateDraft = {
    ...initial, defaultMarkupBps: 1000, taxRateBps: 825,
    lines: initial.lines.map((line, index) => ({
      ...line, quantityThousandths: 1000, unitCostCents: index === 0 ? 10000 : 0, taxable: index === 0, markupBps: null,
    })),
  };
  let commits = 0;
  const render = () => root.render(createElement(AppShell, {
    route: { name: 'estimate', jobId: draft.jobId }, jobId: draft.jobId, jobCount: 1,
    stage: { hasEstimate: true, accepted: false }, title: 'Estimate',
    meta: createElement(EstimateHeaderFacts, {
      draft, locked: false,
      onChange: (recipe: (current: EstimateDraft) => EstimateDraft) => {
        draft = recipe(draft);
        commits += 1;
        render();
      },
    }),
    children: null,
  }));
  await act(async () => render());
  assert.equal(document.querySelector('.view-head')?.getAttribute('data-compact'), 'roomy');
  const amounts = () => [...document.querySelectorAll('[aria-label="Estimate amounts"] > span')]
    .filter((figure) => window.getComputedStyle(figure).display !== 'none').map((figure) => figure.textContent);
  assert.deepEqual(amounts(), ['Total $119.08']);
  const more = document.querySelector<InstanceType<typeof window.HTMLButtonElement>>('button.view-more')!;
  await act(async () => more.click());
  assert.equal(more.getAttribute('aria-expanded'), 'true');
  const tail = document.getElementById(more.getAttribute('aria-controls')!);
  assert.ok(tail?.querySelector('[aria-label="Estimate amounts"]'));
  assert.deepEqual(amounts(), ['Cost $100.00', 'After markup $110.00', 'Tax $9.08', 'Total $119.08']);

  for (const [name, label] of [['Markup', 'Default markup'], ['Tax', 'Tax rate']] as const) {
    const fact = [...document.querySelectorAll('.estimate-percent-fact')].find((element) => element.textContent?.startsWith(name));
    assert.ok(fact);
    const edit = async () => {
      await act(async () => fact.querySelector('button')!.click());
      assert.equal(fact.querySelector(':scope > button'), null, 'the old trigger cannot reopen the editor');
      const input = fact.querySelector('input')!;
      assert.equal(input.getAttribute('aria-label'), label);
      return input;
    };
    const type = async (input: HTMLInputElement, value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new window.InputEvent('input', { bubbles: true }));
      });
    };
    const submit = () => act(async () => {
      fact.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    });
    const checkFocus = async () => {
      await act(async () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
      assert.equal(document.activeElement, fact.querySelector('button'));
    };

    let input = await edit();
    const initial = input.value;
    await type(input, 'bad');
    await submit();
    assert.equal(input.value, 'bad');
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    const error = document.getElementById(input.getAttribute('aria-describedby')!);
    assert.match(error?.textContent ?? '', /Enter a percent/);
    await act(async () => error!.querySelector('button')!.click());
    await checkFocus();

    input = await edit();
    assert.equal(input.value, initial);
    await type(input, '11.25');
    await act(async () => input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    await checkFocus();
    assert.equal(more.getAttribute('aria-expanded'), 'true', 'the editor consumes the first Escape');

    input = await edit();
    assert.equal(input.value, initial);
    await type(input, '11.25');
    await submit();
    await checkFocus();
    assert.match(fact.textContent ?? '', /11\.25%/);
  }

  const saved = readEstimateDraft(draft);
  assert.equal(commits, 2);
  assert.deepEqual([saved.defaultMarkupBps, saved.taxRateBps], [1125, 1125]);
  assert.deepEqual(amounts(), ['Cost $100.00', 'After markup $111.25', 'Tax $12.52', 'Total $123.77']);
  await act(async () => document.activeElement?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, more);
  assert.deepEqual(amounts(), ['Total $123.77']);
});
