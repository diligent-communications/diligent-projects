import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement, useState } from 'react';
import { createServer } from 'vite';
import { deriveDraft, freezeTemplate, setManualCost, type EstimateDraft, type EstimateTemplate } from '../estimate/model.ts';
import { noPendingEstimateEdits, pendingQuantityMessage, type PendingEstimateEdits } from '../estimate/quantity-input.ts';
import type { TypedRevertChoice } from '../offline/job-device-edits.ts';

const template = freezeTemplate(JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate);

/** The real Estimate screen under a paired page's Revert registry, with the Job page's pending text held outside it. */
async function screen(t: TestContext, draft: EstimateDraft, pending: PendingEstimateEdits, options: { amountLocked?: boolean; paired?: boolean } = {}) {
  const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
  const { document } = window;
  const globals = {
    window, document, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
    MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver,
    matchMedia: window.matchMedia.bind(window), getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Element: window.Element, Node: window.Node, CSS: window.CSS,
  };
  Object.assign(globalThis, globals);
  const vite = await createServer({
    root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const { createRoot } = await import('react-dom/client');
  const { EstimateScreen } = await vite.ssrLoadModule('/src/ui/EstimateScreen.tsx') as typeof import('./EstimateScreen.tsx');
  const { TypedRevertChoices } = await vite.ssrLoadModule('/src/ui/TypedRevertMessage.tsx') as typeof import('./TypedRevertMessage.tsx');
  // The grid portals each cell into its own slot; keep them to find the links a person sees.
  const slots: { querySelectorAll: (selector: string) => ArrayLike<unknown> }[] = [];
  const create = document.createElement.bind(document);
  t.mock.method(document, 'createElement', (tag: string, elementOptions?: ElementCreationOptions) => {
    const node = create(tag, elementOptions);
    if (tag === 'div') slots.push(node);
    return node;
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => root.unmount());
    await vite.close();
    await window.close();
    for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
  });

  const mounted: TypedRevertChoice[] = [];
  const register = (choice: TypedRevertChoice) => {
    mounted.push(choice);
    return () => void mounted.splice(mounted.indexOf(choice), 1);
  };
  let held = pending;
  let edits = 0;
  function Harness() {
    const [shown, setShown] = useState(pending);
    held = shown;
    return createElement(TypedRevertChoices.Provider, { value: options.paired === false ? null : register },
      createElement(EstimateScreen, {
        draft, pending: shown, onPendingChange: setShown, documents: [], amountLocked: options.amountLocked,
        onChange: () => { edits += 1; },
      }));
  }
  await act(async () => root.render(createElement(Harness)));
  const settle = () => act(async () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
  await settle();
  return {
    container, settle,
    reverts: () => mounted.map(({ field, lineId, text, applied, message }) => ({ field, lineId, text, applied, message }))
      .sort((x, y) => `${x.field}/${x.lineId}`.localeCompare(`${y.field}/${y.lineId}`)),
    choice: (field: string, lineId: string) => mounted.find((item) => item.field === field && item.lineId === lineId),
    pending: () => held,
    edits: () => edits,
    openAll: async () => {
      const button = [...container.querySelectorAll('button')].find((element) => element.textContent === 'Open all');
      assert.ok(button);
      await act(async () => button.click());
      await settle();
    },
    revertLinks: () => slots.reduce((count, slot) => count + slot.querySelectorAll('.cell-message-revert').length, 0),
  };
}

function fixture() {
  const draft = setManualCost(deriveDraft(template, 'SYN-TYPED-REVERT'), 'carpet', 27_500);
  const pending: PendingEstimateEdits = {
    ...noPendingEstimateEdits,
    quantityFields: { materials: { text: '12x', error: pendingQuantityMessage(10_000), quantity: 10_000, committed: 10_000 } },
    manualCostFields: { carpet: { text: '290.00', baseline: 27_500 } },
  };
  return { draft, pending };
}

const quantity = { field: 'quantity', lineId: 'materials', text: '12x', applied: '10', message: pendingQuantityMessage(10_000) };
const manual = { field: 'manual_cost', lineId: 'carpet', text: '290.00', applied: 27_500, message: 'Manual cost 290.00 not applied' };

test('a Revert choice exists for a cell only while the Estimate screen shows that cell\'s Revert link', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending);
  // The typed quantity keeps its item open; the manual cost's item is closed, so its line and its link are not shown.
  assert.deepEqual(page.reverts(), [quantity]);
  await page.openAll();
  assert.deepEqual(page.reverts(), [manual, quantity]);
  assert.equal(page.edits(), 0);
});

test('an agent\'s Revert drops only its own cell\'s text, and only while the cell still holds the text it was read with', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending);
  await page.openAll();

  assert.equal(page.choice('quantity', 'materials')!.revert('13x'), false, 'newer text is never discarded');
  await page.settle();
  assert.equal(page.pending().quantityFields.materials?.text, '12x');

  let reverted = false;
  await act(async () => { reverted = page.choice('quantity', 'materials')!.revert('12x'); });
  await page.settle();
  assert.equal(reverted, true);
  assert.deepEqual(page.pending().quantityFields, {});
  assert.deepEqual(page.pending().manualCostFields, pending.manualCostFields, 'the other typed text stays');
  assert.deepEqual(page.reverts(), [manual], 'the link and its choice are gone together');
  assert.equal(page.edits(), 0, 'the draft is not changed');

  await act(async () => { reverted = page.choice('manual_cost', 'carpet')!.revert('290.00'); });
  await page.settle();
  assert.equal(reverted, true);
  assert.deepEqual(page.pending().manualCostFields, {});
  assert.deepEqual(page.reverts(), []);
  assert.equal(page.edits(), 0);
});

test('a locked estimate registers no Revert choice', async (t) => {
  const { draft, pending } = fixture();
  const locked = await screen(t, draft, pending, { amountLocked: true });
  await locked.openAll();
  assert.deepEqual(locked.reverts(), []);
});

test('an unpaired page still shows the person the Revert link, with no agent choice', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending, { paired: false });
  await page.openAll();
  assert.deepEqual(page.reverts(), []);
  assert.ok(page.revertLinks() >= 2);
});
