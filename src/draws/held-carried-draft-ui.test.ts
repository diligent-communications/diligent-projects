// Carried-draft identity and preservation UI & predicate tests:
// Verifies engine predicates (`isHeldCarriedDraft`, `isHeldCarriedLineAmountLocked`, `isHeldCarriedContingencyRowLocked`),
// standalone components (`DrawsSheet`, `LineFields`, `DrawHelperPanel`, `ChargePane`), and the assembled `DrawsScreen`
// on both desktop and narrow screens for named carried drafts, explicit `null` / absent / blank identity, scratch
// drafts beside a named draft, and ordinary unheld drafts. Synthetic fixtures only.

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
import { drawsStoreFor } from '../../server/draws-store.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation, type OperationAnswer } from '../../server/operations.ts';
import { emptyContingencyForm } from './client.ts';
import { drawSheetRows } from './draws-sheet.ts';
import {
  createDraft,
  drawHelperRows,
  isHeldCarriedContingencyRowLocked,
  isHeldCarriedDraft,
  isHeldCarriedLineAmountLocked,
} from './engine.ts';
import type { DrawBook } from './model.ts';
import { drawColumnAmounts, sheetDraws } from './sheet-figures.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
const document = window.document;
let narrowViewport = false;
const matchMedia = (query: string) => ({
  matches: query.includes('max-width') ? narrowViewport : false,
  media: query,
  onchange: null,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
  dispatchEvent: () => false,
});

const browserGlobals = {
  window, document, location: window.location, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, HTMLElement: window.HTMLElement,
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  getComputedStyle: window.getComputedStyle.bind(window), matchMedia,
};

let vite: ViteDevServer;
let createRoot: typeof import('react-dom/client').createRoot;
let DrawsScreen: typeof import('./DrawsScreen.tsx').DrawsScreen;
let DrawHelperPanel: typeof import('./DrawHelperPanel.tsx').DrawHelperPanel;
let ChargePane: typeof import('./DrawsPanes.tsx').ChargePane;
let DraftContext: typeof import('./useDraft.ts').DraftContext;
let LineFields: typeof import('./DrawsSheet.tsx').LineFields;
let PanelNote: typeof import('./DrawsSheet.tsx').PanelNote;
let sheetRowsFor: typeof import('./DrawsSheet.tsx').sheetRowsFor;

before(async () => {
  Object.assign(globalThis, browserGlobals);
  Object.defineProperty(window, 'matchMedia', { value: matchMedia, configurable: true });
  ({ createRoot } = await import('react-dom/client'));
  vite = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ DrawsScreen } = await vite.ssrLoadModule('/src/draws/DrawsScreen.tsx'));
  ({ DrawHelperPanel } = await vite.ssrLoadModule('/src/draws/DrawHelperPanel.tsx'));
  ({ ChargePane } = await vite.ssrLoadModule('/src/draws/DrawsPanes.tsx'));
  ({ DraftContext } = await vite.ssrLoadModule('/src/draws/useDraft.ts'));
  ({ LineFields, PanelNote, sheetRowsFor } = await vite.ssrLoadModule('/src/draws/DrawsSheet.tsx'));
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

function seedCedarBook(t: TestContext, opts: { withDraft?: boolean } = {}): DrawBook {
  const directory = mkdtempSync(join(tmpdir(), 'projects-carried-ui-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const run = (name: string, input: Record<string, unknown>) =>
    runOperation(store, name, input, { kind: 'agent', label: 'Synthetic carried UI test' }, () => '2026-12-07T12:00:00.000Z', () => '2026-12-07', true);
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
  if (opts.withDraft === false) history.draft = null;
  const reviewedDigest = ok(run('draws.check_history', { jobId: cedarJobId, expectedEstimateRevision: revision, history })).historyDigest;
  ok(run('draws.import_history', { jobId: cedarJobId, requestId: 'import-1', expectedEstimateRevision: revision, reviewedDigest, history }));
  return structuredClone(drawsStoreFor(store).read(cedarJobId)!.book) as DrawBook;
}

function makeHeldNamedBook(t: TestContext): DrawBook {
  const book = seedCedarBook(t, { withDraft: true });
  book.transfer = {
    ...book.transfer!,
    billingHold: { reason: 'contract_and_funding_basis_pending', at: '2026-12-07T12:00:00.000Z' },
    carriedDraftId: 'draw-4',
  };
  const roof = book.lines.find((line) => line.lineId === 'roof')!;
  roof.manualCostCents = 400000;
  const frame = book.lines.find((line) => line.lineId === 'frame')!;
  frame.approvedCents = 1350000;
  frame.done = true;
  const draw4 = book.draws.find((draw) => draw.drawId === 'draw-4')!;
  const roofEntry = draw4.entries.find((entry) => entry.lineId === 'roof')!;
  roofEntry.currentCents = 149500;
  roofEntry.percentCompleteBps = 9000; // intentionally stale relative to 149500
  const frameEntry = draw4.entries.find((entry) => entry.lineId === 'frame');
  if (frameEntry) frameEntry.currentCents = 3000;
  else draw4.entries.push({ lineId: 'frame', currentCents: 3000, percentCompleteBps: null });
  book.contingency.fundedCents = 70000;
  return book;
}

async function mount(t: TestContext, element: React.ReactElement) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const rootNode = createRoot(host as unknown as Element);
  t.after(async () => {
    await act(async () => { rootNode.unmount(); });
    host.remove();
  });
  await act(async () => { rootNode.render(element); });
  return host;
}

test('carried-draft predicates identify only an exact nonempty working draft on a held book and lock only irreplaceable amounts/rows', (t) => {
  const held = makeHeldNamedBook(t);
  const heldWithScratch = createDraft(held, 'draft-scratch');

  // Named working draft qualifies; issued draw, unknown draw, and scratch draft do not.
  assert.equal(isHeldCarriedDraft(heldWithScratch, 'draw-4'), true);
  assert.equal(isHeldCarriedDraft(heldWithScratch, 'draft-scratch'), false);
  assert.equal(isHeldCarriedDraft(heldWithScratch, 'draw-1'), false);
  assert.equal(isHeldCarriedDraft(heldWithScratch, 'no-such-draw'), false);

  // Explicit null, absent, blank, and issued-draw carriedDraftId qualify NO draft.
  for (const carriedDraftId of [null, undefined, '', '   ', 'draw-1'] as Array<string | null | undefined>) {
    const book = structuredClone(heldWithScratch);
    if (carriedDraftId === undefined) delete book.transfer!.carriedDraftId;
    else book.transfer!.carriedDraftId = carriedDraftId;
    assert.equal(isHeldCarriedDraft(book, 'draw-4'), false, `carriedDraftId=${String(carriedDraftId)} must not match draw-4`);
    assert.equal(isHeldCarriedDraft(book, 'draft-scratch'), false, `carriedDraftId=${String(carriedDraftId)} must not match scratch`);
  }

  // Unheld book qualifies NO draft even if carriedDraftId were populated.
  const unheld = structuredClone(held);
  delete unheld.transfer!.billingHold;
  assert.equal(isHeldCarriedDraft(unheld, 'draw-4'), false);

  // Line amount lock: over-limit open `roof` and positive closed `frame` lock; reversible open `co1` and $0 `demo` stay unlocked.
  assert.equal(isHeldCarriedLineAmountLocked(heldWithScratch, 'draw-4', 'roof'), true);
  assert.equal(isHeldCarriedLineAmountLocked(heldWithScratch, 'draw-4', 'frame'), true);
  assert.equal(isHeldCarriedLineAmountLocked(heldWithScratch, 'draw-4', 'co1'), false);
  assert.equal(isHeldCarriedLineAmountLocked(heldWithScratch, 'draw-4', 'demo'), false);
  assert.equal(isHeldCarriedLineAmountLocked(heldWithScratch, 'draft-scratch', 'roof'), false);

  // Contingency row lock: overdrawn, unfunded, and unstated-tax lock; reversible funded boolean-tax row stays unlocked.
  assert.equal(isHeldCarriedContingencyRowLocked(held, 'draw-4', 'r3'), true, 'overdrawn pool locks r3');
  const unfunded = structuredClone(held);
  unfunded.contingency.fundedCents = null;
  assert.equal(isHeldCarriedContingencyRowLocked(unfunded, 'draw-4', 'r3'), true, 'unfunded pool locks r3');
  const funded = structuredClone(held);
  funded.contingency.fundedCents = 200000;
  assert.equal(isHeldCarriedContingencyRowLocked(funded, 'draw-4', 'r3'), false, 'funded reversible boolean-tax row stays unlocked');
  funded.draws.find((draw) => draw.drawId === 'draw-4')!.contingencyRows.push({
    rowId: 'r-unstated', description: 'Synthetic unstated', amountCents: 1000, attributedLineId: null, costCode: null,
  });
  assert.equal(isHeldCarriedContingencyRowLocked(funded, 'draw-4', 'r-unstated'), true, 'unstated-tax row locks even when funded');
});

test('desktop DrawsSheet, DrawHelperPanel, narrow LineFields, and ChargePane render locked carried controls read-only/disabled while preserving notes and reversible controls', async (t) => {
  const held = makeHeldNamedBook(t);
  const draw4 = held.draws.find((draw) => draw.drawId === 'draw-4')!;
  const draws = sheetDraws(held);
  const amounts = drawColumnAmounts(held, draws);
  const helpers = drawHelperRows(held, draw4.drawId);
  const sheet = drawSheetRows(held, helpers, draws, amounts, true);
  const draftStore = { drafts: {}, setDraft: () => {}, updateDraft: () => {} };
  const sheetCtx = {
    book: held, draw: draw4, amounts, locked: false, busy: false, drafts: {},
    form: emptyContingencyForm(),
    apply: async () => null, open: () => {}, editForm: () => {}, add: () => {}, discard: () => {},
  };

  // Locked rows (`roof` over-limit, `frame` positive closed): read-only amount & percent, editable Note, no stale Recalculate row.
  for (const [lineId, expectedMoney] of [['roof', '$1,495.00'], ['frame', '$30.00']] as const) {
    const row = sheet.find((entry) => entry.kind === 'line' && entry.line.lineId === lineId)!;
    const builtRows = sheetRowsFor(row, sheetCtx);
    assert.equal(builtRows.length, 1, `locked carried line ${lineId} suppresses stale Recalculate message row`);
    const built = builtRows[0]!;
    assert.deepEqual(built.editable, ['note'], `locked carried line ${lineId} keeps only note editable`);

    const amtHost = await mount(t, createElement(DraftContext.Provider, { value: draftStore }, built.cells['draw:draw-4'] as React.ReactNode));
    assert.equal(amtHost.querySelector('input'), null, `locked carried line ${lineId} renders read-only amount`);
    assert.equal((amtHost.textContent ?? '').includes(expectedMoney), true);
    assert.equal((amtHost.textContent ?? '').includes('Remainder'), false);

    const pctHost = await mount(t, createElement(DraftContext.Provider, { value: draftStore }, built.cells.percent as React.ReactNode));
    assert.equal(pctHost.querySelector('input'), null, `locked carried line ${lineId} renders read-only percent`);

    const noteHost = await mount(t, createElement(DraftContext.Provider, { value: draftStore }, built.cells.note as React.ReactNode));
    assert.ok(noteHost.querySelector('input'), `locked carried line ${lineId} keeps Note input editable`);
  }

  // Reversible open line `co1` on the same held carried draft stays editable in DrawsSheet.
  const co1Row = sheet.find((entry) => entry.kind === 'line' && entry.line.lineId === 'co1')!;
  const co1Built = sheetRowsFor(co1Row, sheetCtx)[0]!;
  const co1AmtHost = await mount(t, createElement(DraftContext.Provider, { value: draftStore }, co1Built.cells['draw:draw-4'] as React.ReactNode));
  assert.ok(co1AmtHost.querySelector('input'), 'reversible open line co1 keeps amount input editable');
  assert.match(co1AmtHost.textContent ?? '', /Remainder/);

  // Locked Contingency row `r3`: sheet Remove button disabled with held title.
  const r3Row = sheet.find((entry) => entry.kind === 'contingency' && entry.row.rowId === 'r3')!;
  const r3Built = sheetRowsFor(r3Row, sheetCtx)[0]!;
  const r3DoneHost = await mount(t, createElement('div', null, r3Built.cells.done as React.ReactNode));
  const r3Btn = r3DoneHost.querySelector('button') as unknown as { disabled: boolean; title: string };
  assert.equal(r3Btn.disabled, true);
  assert.match(r3Btn.title, /Billing on this job is held/i);

  // DrawHelperPanel + narrow LineFields for locked `roof`: shows held wording, omits Bill suggested & % complete, keeps Note editable.
  const roofHelper = helpers.find((item) => item.lineId === 'roof')!;
  assert.notEqual(roofHelper.suggestedBillCents, null, 'fixture has a suggestion so omitting Bill suggested is proven');
  const helperLockedHost = await mount(t, createElement(DraftContext.Provider, { value: draftStore }, createElement(DrawHelperPanel, {
    row: roofHelper,
    locked: false,
    amountLocked: true,
    lineFields: createElement(LineFields, {
      row: roofHelper, drawId: 'draw-4', locked: false, busy: false, apply: async () => null, costPlusJob: false, requestLineFinish: undefined, amountLocked: true,
    }),
    lineNote: createElement(PanelNote, { drawId: 'draw-4', lineId: 'roof', saved: '', locked: false, apply: async () => null }),
    onUseSuggestion: () => {},
    onOverride: () => {},
    onManualCost: () => {},
    onMarkup: () => {},
  })));
  assert.match(helperLockedHost.textContent ?? '', /Carried amount preserved while billing is held\./);
  assert.equal((helperLockedHost.textContent ?? '').includes('Bill suggested'), false);
  assert.equal((helperLockedHost.textContent ?? '').includes('% complete'), false, 'narrow LineFields hides % complete when amountLocked');
  const noteInput = [...helperLockedHost.querySelectorAll('label')].find((el) => el.textContent?.includes('Note'))?.querySelector('input') as unknown as { readOnly: boolean } | null;
  assert.ok(noteInput && noteInput.readOnly === false, 'narrow PanelNote stays editable on locked carried line');

  // Also verify unlocked reversible `co1` in DrawHelperPanel + narrow LineFields keeps % complete and omits held wording.
  const co1Helper = helpers.find((item) => item.lineId === 'co1')!;
  const helperUnlockedHost = await mount(t, createElement(DraftContext.Provider, { value: draftStore }, createElement(DrawHelperPanel, {
    row: { ...co1Helper, suggestedBillCents: 10000 },
    locked: false,
    amountLocked: false,
    lineFields: createElement(LineFields, {
      row: co1Helper, drawId: 'draw-4', locked: false, busy: false, apply: async () => null, costPlusJob: false, requestLineFinish: undefined, amountLocked: false,
    }),
    onUseSuggestion: () => {},
    onOverride: () => {},
    onManualCost: () => {},
    onMarkup: () => {},
  })));
  assert.equal((helperUnlockedHost.textContent ?? '').includes('Carried amount preserved while billing is held.'), false);
  assert.match(helperUnlockedHost.textContent ?? '', /Bill suggested/);
  assert.match(helperUnlockedHost.textContent ?? '', /% complete/);

  // ChargePane with removeHeld=true vs removeHeld=false.
  const chargeRow = draw4.contingencyRows.find((row) => row.rowId === 'r3')!;
  const lockedChargeHost = await mount(t, createElement(ChargePane, {
    book: held, row: chargeRow, locked: false, removeHeld: true, busy: false, onRemove: () => {}, onChooseTax: () => {},
  }));
  const lockedRemove = [...lockedChargeHost.querySelectorAll('button')].find((btn) => btn.textContent === 'Remove') as unknown as { disabled: boolean; title: string };
  assert.equal(lockedRemove.disabled, true);
  assert.match(lockedRemove.title, /Billing on this job is held/i);
  assert.match(lockedChargeHost.textContent ?? '', /Carried amount preserved while billing is held\./);

  const unlockedChargeHost = await mount(t, createElement(ChargePane, {
    book: held, row: chargeRow, locked: false, removeHeld: false, busy: false, onRemove: () => {}, onChooseTax: () => {},
  }));
  const unlockedRemove = [...unlockedChargeHost.querySelectorAll('button')].find((btn) => btn.textContent === 'Remove') as unknown as { disabled: boolean };
  assert.equal(unlockedRemove.disabled, false);
  assert.equal((unlockedChargeHost.textContent ?? '').includes('Carried amount preserved while billing is held.'), false);
});

test('assembled DrawsScreen (desktop and narrow) guards named carried draft while keeping scratch, null/absent identity, and ordinary unheld drafts usable', async (t) => {
  const heldWithScratch = createDraft(makeHeldNamedBook(t), 'draft-scratch');

  // 1. Desktop assembled DrawsScreen on named carried draft `draw-4`: Delete draft… disabled with held wording.
  narrowViewport = false;
  const desktopHost = await mount(t, createElement(DrawsScreen, { initialBook: heldWithScratch, initialDrawId: 'draw-4' }));
  const heldDeleteBtn = [...desktopHost.querySelectorAll('button')].find((btn) => btn.textContent?.includes('Delete draft')) as unknown as { disabled: boolean; title: string };
  assert.equal(heldDeleteBtn.disabled, true);
  assert.match(heldDeleteBtn.title, /Billing on this job is held/i);
  assert.match(desktopHost.textContent ?? '', /Carried draft preserved while billing is held\./);

  // 2. Narrow assembled DrawsScreen on named carried draft `draw-4`: Delete draft… disabled with held wording,
  //    and selecting scratch draft on narrow screen re-enables Delete draft… and removes the held-draft note.
  narrowViewport = true;
  t.after(() => { narrowViewport = false; });
  const narrowHost = await mount(t, createElement(DrawsScreen, { initialBook: heldWithScratch, initialDrawId: 'draw-4' }));
  const narrowDeleteBtn = [...narrowHost.querySelectorAll('button')].find((btn) => btn.textContent?.includes('Delete draft')) as unknown as { disabled: boolean; title: string };
  assert.equal(narrowDeleteBtn.disabled, true, 'narrow view disables Delete draft on carried draft');
  assert.match(narrowDeleteBtn.title, /Billing on this job is held/i);
  assert.match(narrowHost.textContent ?? '', /Carried draft preserved while billing is held\./);

  const narrowScratchHost = await mount(t, createElement(DrawsScreen, { initialBook: heldWithScratch, initialDrawId: 'draft-scratch' }));
  const narrowScratchDeleteBtn = [...narrowScratchHost.querySelectorAll('button')].find((btn) => btn.textContent?.includes('Delete draft')) as unknown as { disabled: boolean };
  assert.equal(narrowScratchDeleteBtn.disabled, false, 'narrow view keeps Delete draft enabled on scratch draft');
  assert.equal((narrowScratchHost.textContent ?? '').includes('Carried draft preserved while billing is held.'), false);

  // 3. Scratch draft beside named carried draft keeps Delete draft… enabled with no held-draft note.
  narrowViewport = false;
  const scratchHost = await mount(t, createElement(DrawsScreen, { initialBook: heldWithScratch, initialDrawId: 'draft-scratch' }));
  const scratchDeleteBtn = [...scratchHost.querySelectorAll('button')].find((btn) => btn.textContent?.includes('Delete draft')) as unknown as { disabled: boolean };
  assert.equal(scratchDeleteBtn.disabled, false, 'scratch draft beside carried draft keeps Delete draft enabled');
  assert.equal((scratchHost.textContent ?? '').includes('Carried draft preserved while billing is held.'), false);

  // 4. Held books with explicit null or absent carriedDraftId keep scratch draft Delete draft… enabled.
  for (const variant of ['null', 'absent'] as const) {
    const noCarried = createDraft(seedCedarBook(t, { withDraft: false }), 'draft-scratch');
    noCarried.transfer = {
      ...noCarried.transfer!,
      billingHold: { reason: 'contract_and_funding_basis_pending', at: '2026-12-07T12:00:00.000Z' },
      ...(variant === 'null' ? { carriedDraftId: null } : {}),
    };
    if (variant === 'absent') delete noCarried.transfer.carriedDraftId;
    const host = await mount(t, createElement(DrawsScreen, { initialBook: noCarried, initialDrawId: 'draft-scratch' }));
    const deleteBtn = [...host.querySelectorAll('button')].find((btn) => btn.textContent?.includes('Delete draft')) as unknown as { disabled: boolean };
    assert.equal(deleteBtn.disabled, false, `held book with ${variant} carriedDraftId keeps scratch Delete draft enabled`);
    assert.equal((host.textContent ?? '').includes('Carried draft preserved while billing is held.'), false);
  }

  // 5. Ordinary unheld Cedar draft keeps Delete draft… enabled.
  const ordinary = seedCedarBook(t, { withDraft: true });
  const ordinaryHost = await mount(t, createElement(DrawsScreen, { initialBook: ordinary, initialDrawId: 'draw-4' }));
  const ordinaryDeleteBtn = [...ordinaryHost.querySelectorAll('button')].find((btn) => btn.textContent?.includes('Delete draft')) as unknown as { disabled: boolean };
  assert.equal(ordinaryDeleteBtn.disabled, false);
});
