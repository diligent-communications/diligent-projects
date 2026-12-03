import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window, type HTMLButtonElement, type HTMLElement as PageElement, type HTMLInputElement } from 'happy-dom';
import { act, createElement, useState } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import { deriveDraft, freezeTemplate, readEstimateDraft, setQuantity, type EstimateDraft, type EstimateTemplate } from '../estimate/model.ts';
import { proposalContent, putProposalRow } from '../estimate/proposal.ts';
import { noPendingEstimateEdits, type PendingEstimateEdits } from '../estimate/quantity-input.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const template = freezeTemplate(JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate);
const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
const document = window.document;
const browserGlobals = {
  window, document, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, matchMedia: window.matchMedia.bind(window),
  getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window), HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
};
let vite: ViteDevServer;
let createRoot: typeof import('react-dom/client').createRoot;
let EstimateScreen: typeof import('./EstimateScreen.tsx').EstimateScreen;

before(async () => {
  Object.assign(globalThis, browserGlobals);
  ({ createRoot } = await import('react-dom/client'));
  vite = await createServer({
    root, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ EstimateScreen } = await vite.ssrLoadModule('/src/ui/EstimateScreen.tsx'));
});

after(async () => {
  await vite?.close();
  await window.close();
  for (const key of Object.keys(browserGlobals)) Reflect.deleteProperty(globalThis, key);
});

type HeldEdit = { recipe: (draft: EstimateDraft) => EstimateDraft; settle: (problem: string | null) => Promise<void> };

const unread = 'The saved Customer to furnish list could not be read, so nothing changed. Your text is kept. Try again when the local API is reachable.';

/**
 * Mount the Estimate screen with a Customer to furnish handler whose read is held until the test settles it, as the job
 * screen's handler is while it reads the saved rows from the local API. A settled success applies the edit to the
 * latest draft, as the job screen does.
 */
async function mountEstimate(t: TestContext) {
  const held: HeldEdit[] = [];
  let draft: EstimateDraft = readEstimateDraft(putProposalRow(setQuantity(deriveDraft(template, 'SYN-FURNISH-UI'), 'exterior-doors', 3),
    'customer_furnished', 'tile', 'Synthetic floor tile'));
  let setShown: ((draft: EstimateDraft) => void) | undefined;
  function Harness() {
    const [shown, setDraft] = useState(draft);
    const [pending, setPending] = useState<PendingEstimateEdits>(noPendingEstimateEdits);
    setShown = setDraft;
    return createElement(EstimateScreen, {
      draft: shown,
      onChange: (recipe: (current: EstimateDraft) => EstimateDraft) => {
        draft = recipe(draft);
        setDraft(draft);
      },
      pending,
      onPendingChange: setPending,
      documents: [],
      onCustomerFurnishedEdit: (recipe: (current: EstimateDraft) => EstimateDraft) => new Promise<string | null>((resolve) => {
        held.push({
          recipe,
          settle: (problem) => act(async () => {
            if (!problem) {
              draft = recipe(draft);
              setShown?.(draft);
            }
            resolve(problem);
          }),
        });
      }),
    });
  }
  const slots: PageElement[] = [];
  const create = document.createElement.bind(document);
  t.mock.method(document, 'createElement', (tag: string, options?: ElementCreationOptions) => {
    const element = create(tag, options);
    if (tag === 'div') slots.push(element as unknown as PageElement);
    return element;
  });
  const container = document.createElement('div');
  document.body.append(container);
  const app = createRoot(container as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => app.unmount());
    container.remove();
  });
  await act(async () => app.render(createElement(Harness)));

  // The sheet draws each cell into its own slot node, which the grid library attaches; here they stay detached.
  const slot = (row: string, column: string) => {
    const node = slots.find((element) => element.dataset.row === row && element.dataset.column === column);
    assert.ok(node, `the ${column} cell of ${row} is drawn`);
    return node;
  };
  const addRow = 'proposal:add:customer_furnished';
  const field = () => {
    const element = slot(addRow, 'item').querySelector<HTMLInputElement>('input[aria-label="New customer-furnished item"]');
    assert.ok(element, 'the Customer to furnish add field is shown');
    return element;
  };
  const addButton = () => {
    const element = slot(addRow, 'helper').querySelector<HTMLButtonElement>('button[aria-label="Add customer-furnished item"]');
    assert.ok(element, 'the Customer to furnish Add button is shown');
    return element;
  };
  return {
    held,
    rows: () => proposalContent(draft).customerFurnished ?? [],
    text: () => field().value,
    message: () => slot(addRow, 'item').querySelector('[role="alert"] .cell-message-text')?.textContent ?? null,
    async type(text: string) {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        assert.ok(setter);
        setter.call(field(), text);
        field().dispatchEvent(new window.Event('input', { bubbles: true }));
      });
    },
    async press(key: 'Enter' | 'Escape') {
      await act(async () => {
        field().dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      });
    },
    async add() {
      await act(async () => addButton().click());
    },
  };
}

test('a refused Customer to furnish read keeps the text typed while it was held, and a retry adds it once', async (t) => {
  const screen = await mountEstimate(t);
  await screen.type('Synthetic utility sink');
  await screen.press('Enter');
  assert.equal(screen.held.length, 1);
  // The writer keeps typing in the same field while the saved rows are read.
  await screen.type('Synthetic utility sink and faucet');
  await screen.held[0]!.settle(unread);
  assert.equal(screen.text(), 'Synthetic utility sink and faucet');
  assert.equal(screen.message(), unread);
  assert.deepEqual(screen.rows().map(({ text }) => text), ['Synthetic floor tile']);

  await screen.add();
  assert.equal(screen.held.length, 2);
  await screen.held[1]!.settle(null);
  assert.deepEqual(screen.rows().map(({ text }) => text), ['Synthetic floor tile', 'Synthetic utility sink and faucet']);
  assert.equal(screen.text(), '');
  assert.equal(screen.message(), null);
});

test('repeated Enter and Add while a Customer to furnish read is held submit once, and a second add after it settles is its own row', async (t) => {
  const screen = await mountEstimate(t);
  await screen.type('Synthetic utility sink');
  await screen.press('Enter');
  await screen.press('Enter');
  await screen.add();
  await screen.add();
  assert.equal(screen.held.length, 1);
  await screen.held[0]!.settle(null);
  assert.deepEqual(screen.rows().map(({ text }) => text), ['Synthetic floor tile', 'Synthetic utility sink']);
  assert.equal(screen.text(), '');

  await screen.type('Synthetic light fixtures');
  await screen.add();
  await screen.press('Enter');
  assert.equal(screen.held.length, 2);
  await screen.held[1]!.settle(null);
  const rows = screen.rows();
  assert.deepEqual(rows.map(({ text }) => text), ['Synthetic floor tile', 'Synthetic utility sink', 'Synthetic light fixtures']);
  assert.equal(new Set(rows.map(({ id }) => id)).size, 3);
});

test('a saved Customer to furnish add keeps text typed after it was sent, and never brings back a reverted field', async (t) => {
  const screen = await mountEstimate(t);
  await screen.type('Synthetic utility sink');
  await screen.press('Enter');
  await screen.type('Synthetic light fixtures');
  await screen.held[0]!.settle(null);
  assert.deepEqual(screen.rows().map(({ text }) => text), ['Synthetic floor tile', 'Synthetic utility sink']);
  assert.equal(screen.text(), 'Synthetic light fixtures');

  // The newer text is its own submission once the first has settled.
  await screen.press('Enter');
  assert.equal(screen.held.length, 2);
  await screen.press('Escape');
  assert.equal(screen.text(), '');
  await screen.held[1]!.settle(unread);
  assert.equal(screen.text(), '');
  assert.equal(screen.message(), null);

  await screen.type('Synthetic grab bars');
  await screen.press('Enter');
  await screen.press('Escape');
  await screen.held[2]!.settle(null);
  assert.equal(screen.text(), '');
  assert.deepEqual(screen.rows().map(({ text }) => text), ['Synthetic floor tile', 'Synthetic utility sink', 'Synthetic grab bars']);
});
