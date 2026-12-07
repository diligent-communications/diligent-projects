// Held carryover UI & assembled-screen checks:
// 1. ChangeOrderPane wraps carried Approval record and Signed copy cleanly inside the panel at desktop and narrow widths
//    using the scoped .draw-change-order .helper-rows .draw-order-text rules without altering global .helper-rows dd.
// 2. DrawsSheet suppresses derived Approved, Left, Final and Difference subtotal cells (Lines total, Change orders total,
//    Total, whole job) on the held-by-basis sheet — including the positive-Left variant — while keeping exact per-Draw
//    billed and draft amounts, labeled HeldHistoryFacts, held line-finish/CustomerDraws controls, and ordinary subtotals.
// 3. PreviewScreen, ContractBar, EstimateHeaderFacts, JobPage and PoolPane visibly distinguish historic held basis from
//    active contract approval/signing and suppress operative signing, contract keep/preview, Print/PDF and Contingency funding.
// 4. Held Estimate footer and held Draws issue guidance avoid contradictory accepted/signing instructions.
// 5. Real held import integration with the named-draft preservation guard: carried Pine draft locks while held import with
//    `draft: null` (`carriedDraftId: null`) keeps newly created scratch drafts fully editable/deletable on desktop & narrow.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import { cedarEstimateImport, cedarHistory, cedarJobId, files, pineEstimateImport, pineHeldHistory, pineJobId } from '../../checks/history-transfer-fixture.ts';
import { sampleBusiness } from '../../checks/paper-fixture.ts';
import { drawsStoreFor } from '../../server/draws-store.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation, type OperationAnswer } from '../../server/operations.ts';
import { emptyContingencyForm } from './client.ts';
import { createDraft, drawHelperRows, issueBlockers } from './engine.ts';
import { drawSheetRows } from './draws-sheet.ts';
import { drawColumnAmounts, sheetDraws } from './sheet-figures.ts';
import type { DrawBook } from './model.ts';
import type { LocalRecord } from '../jobs/revision.ts';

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
let ChangeOrderPane: typeof import('./ChangeOrderPane.tsx').ChangeOrderPane;
let DrawsScreen: typeof import('./DrawsScreen.tsx').DrawsScreen;
let PoolPane: typeof import('./DrawsPanes.tsx').PoolPane;
let CustomerDraws: typeof import('./CustomerDraws.tsx').CustomerDraws;
let DraftContext: typeof import('./useDraft.ts').DraftContext;
let LineFields: typeof import('./DrawsSheet.tsx').LineFields;
let sheetRowsFor: typeof import('./DrawsSheet.tsx').sheetRowsFor;
let ContractBar: typeof import('../ui/ContractBar.tsx').ContractBar;
let contractBarState: typeof import('../ui/ContractBar.tsx').contractBarState;
let PreviewScreen: typeof import('../ui/PreviewScreen.tsx').PreviewScreen;
let EstimateHeaderFacts: typeof import('../ui/EstimateScreen.tsx').EstimateHeaderFacts;
let JobPage: typeof import('../ui/JobPage.tsx').JobPage;
let estimateLockFooterLabel: typeof import('../ui/JobApp.tsx').estimateLockFooterLabel;
let DrawSummary: typeof import('./DrawSummary.tsx').DrawSummary;
let visibleIssueReasons: typeof import('./DrawSummary.tsx').visibleIssueReasons;
let AppShell: typeof import('../shell/AppShell.tsx').AppShell;
let estimateStatus: typeof import('../shell/status.ts').estimateStatus;
let phoneFooterItems: typeof import('../shell/status.ts').phoneFooterItems;
let removeStatusItem: typeof import('../shell/status.ts').removeStatusItem;
let setStatusItem: typeof import('../shell/status.ts').setStatusItem;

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
  ({ ChangeOrderPane } = await vite.ssrLoadModule('/src/draws/ChangeOrderPane.tsx'));
  ({ DrawsScreen } = await vite.ssrLoadModule('/src/draws/DrawsScreen.tsx'));
  ({ PoolPane } = await vite.ssrLoadModule('/src/draws/DrawsPanes.tsx'));
  ({ CustomerDraws } = await vite.ssrLoadModule('/src/draws/CustomerDraws.tsx'));
  ({ DraftContext } = await vite.ssrLoadModule('/src/draws/useDraft.ts'));
  ({ LineFields, sheetRowsFor } = await vite.ssrLoadModule('/src/draws/DrawsSheet.tsx'));
  ({ ContractBar, contractBarState } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx'));
  ({ PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx'));
  ({ EstimateHeaderFacts } = await vite.ssrLoadModule('/src/ui/EstimateScreen.tsx'));
  ({ JobPage } = await vite.ssrLoadModule('/src/ui/JobPage.tsx'));
  ({ estimateLockFooterLabel } = await vite.ssrLoadModule('/src/ui/JobApp.tsx'));
  ({ DrawSummary, visibleIssueReasons } = await vite.ssrLoadModule('/src/draws/DrawSummary.tsx'));
  ({ AppShell } = await vite.ssrLoadModule('/src/shell/AppShell.tsx'));
  ({ estimateStatus, phoneFooterItems, removeStatusItem, setStatusItem } = await vite.ssrLoadModule('/src/shell/status.ts'));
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

function seedStore(t: TestContext, options: { positiveLeft?: boolean; noDraft?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-held-ui-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const run = (name: string, input: Record<string, unknown>) =>
    runOperation(store, name, input, { kind: 'agent', label: 'Synthetic UI test' }, () => '2026-12-07T12:00:00.000Z', () => '2026-12-07', true);
  ok(run('billing.update_settings', { baseRevision: 1, requestId: 'settings-1', business: sampleBusiness }));

  const pineRev = ok(run('estimate.import', pineEstimateImport())).revision as number;
  ok(run('draws.keep_history_original', {
    jobId: pineJobId,
    sha256: files.d2!.document.sha256,
    byteLength: files.d2!.document.byteLength,
    documentBase64: files.d2!.bytes.toString('base64'),
  }));
  const history = pineHeldHistory();
  if (options.positiveLeft) {
    history.draws[1].entries.find((entry: Record<string, any>) => entry.lineId === 'p6').currentCents = 60000;
    history.draws[1].customerChargeCents -= 40000;
  }
  if (options.noDraft) {
    history.draft = null;
  }
  const pineDigest = ok(run('draws.check_history', { jobId: pineJobId, expectedEstimateRevision: pineRev, history })).historyDigest;
  ok(run('draws.import_history', { jobId: pineJobId, requestId: 'import-pine-1', expectedEstimateRevision: pineRev, reviewedDigest: pineDigest, history }));

  const cedarRev = ok(run('estimate.import', cedarEstimateImport())).revision as number;
  for (const file of Object.values(files)) {
    ok(run('draws.keep_history_original', {
      jobId: cedarJobId,
      sha256: file.document.sha256,
      byteLength: file.document.byteLength,
      documentBase64: file.bytes.toString('base64'),
    }));
  }
  const cedarHist = cedarHistory();
  const cedarDigest = ok(run('draws.check_history', { jobId: cedarJobId, expectedEstimateRevision: cedarRev, history: cedarHist })).historyDigest;
  ok(run('draws.import_history', { jobId: cedarJobId, requestId: 'import-cedar-1', expectedEstimateRevision: cedarRev, reviewedDigest: cedarDigest, history: cedarHist }));

  return {
    store,
    run,
    pineBook: structuredClone(drawsStoreFor(store).read(pineJobId)!.book) as DrawBook,
    cedarBook: structuredClone(drawsStoreFor(store).read(cedarJobId)!.book) as DrawBook,
  };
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

async function waitFor(predicate: () => boolean, label: () => string) {
  for (let i = 0; i < 60; i += 1) {
    if (predicate()) return;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  }
  assert.fail(`Timed out waiting for ${label()}`);
}

test('ChangeOrderPane wraps carried Approval record and Signed copy with scoped CSS rules and hides Void on consumed orders', async (t) => {
  const { pineBook } = seedStore(t);
  const order = pineBook.changeOrders![0]!;
  const host = await mount(t, createElement(ChangeOrderPane, {
    order,
    lines: pineBook.lines,
    canVoid: false,
    busy: false,
    controls: {
      apply: async () => null,
      errors: {},
      setProblem: () => {},
      addRow: { form: emptyContingencyForm(), edit: () => {}, discard: () => {}, add: () => {} },
    },
    documents: new Map(),
  }));

  const rows = [...host.querySelectorAll('.draw-change-order .helper-rows > div')];
  const approvalRow = rows.find((row) => row.querySelector('dt')?.textContent === 'Approval record');
  assert.ok(approvalRow, 'carried Approval record row renders');
  const approvalDd = approvalRow.querySelector('dd');
  assert.ok(approvalDd?.classList.contains('draw-order-text'), 'Approval record dd carries scoped wrapping class');
  assert.equal(approvalDd?.textContent, 'Verbal, recorded by Synthetic office recorder A in the earlier records');

  const signedRow = rows.find((row) => row.querySelector('dt')?.textContent === 'Signed copy');
  const signedDd = signedRow?.querySelector('dd');
  assert.ok(signedDd?.classList.contains('draw-order-text'), 'Signed copy dd carries scoped wrapping class');
  assert.equal(signedDd?.textContent, 'None in the earlier records');
  assert.equal(host.textContent?.includes('Void…'), false, 'consumed carried change order does not offer Void');

  // Verify draws.css scopes the wrap rule strictly to .draw-change-order .helper-rows (never global .helper-rows dd).
  const css = readFileSync(join(root, 'src/draws/draws.css'), 'utf8');
  assert.match(css, /\.draw-change-order \.helper-rows \.draw-order-text\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere;[^}]*white-space:\s*normal;/);
  assert.match(css, /\.draw-change-order \.helper-rows div:has\(> \.draw-order-text\) > dt\s*\{[^}]*flex:\s*none;[^}]*white-space:\s*nowrap;/);
});

test('DrawsSheet suppresses Approved, Left, Final and Difference subtotal cells on held-by-basis sheet (including positive Left variant) while retaining per-Draw amounts and ordinary behavior', async (t) => {
  const { pineBook, cedarBook } = seedStore(t, { positiveLeft: true });
  const pineDraw = pineBook.draws.find((draw) => draw.drawId === 'pine-draw-4')!;
  const pineDraws = sheetDraws(pineBook);
  const pineAmounts = drawColumnAmounts(pineBook, pineDraws);
  const pineSheet = drawSheetRows(pineBook, drawHelperRows(pineBook, pineDraw.drawId), pineDraws, pineAmounts, true);

  const renderCellText = async (node: unknown) => {
    const host = await mount(t, createElement('div', null, node as React.ReactNode));
    return host.textContent ?? '';
  };

  for (const key of ['total', 'change-orders-total', 'whole-job'] as const) {
    const row = pineSheet.find((entry) => entry.kind === 'total' && entry.key === key)!;
    const built = sheetRowsFor(row, {
      book: pineBook, draw: pineDraw, amounts: pineAmounts, locked: false, busy: false, drafts: {},
      form: emptyContingencyForm(),
      apply: async () => null, open: () => {}, editForm: () => {}, add: () => {}, discard: () => {},
    })[0]!;
    for (const column of ['approved', 'left', 'final', 'difference'] as const) {
      assert.equal(await renderCellText(built.cells[column]), '—', `held ${key}.${column} must render dash`);
    }
    const itemText = await renderCellText(built.cells.item);
    assert.equal(itemText.includes('Left'), false, `held ${key} narrow item cell must omit operative Left`);
    if (key === 'total' || key === 'whole-job') {
      assert.equal(await renderCellText(built.cells['draw:pine-draw-1']), '$3,500.00');
      assert.equal(await renderCellText(built.cells['draw:pine-draw-2']), '$2,150.00');
      assert.equal(await renderCellText(built.cells['draw:pine-draw-3']), '$2,340.00');
      assert.equal(await renderCellText(built.cells['draw:pine-draw-4']), '$150.00');
    }
  }

  // Ordinary unheld Cedar sheet keeps numeric Approved, Left, Final and Difference subtotals.
  const cedarDraw = cedarBook.draws.find((draw) => draw.drawId === 'draw-4')!;
  const cedarDraws = sheetDraws(cedarBook);
  const cedarAmounts = drawColumnAmounts(cedarBook, cedarDraws);
  const cedarSheet = drawSheetRows(cedarBook, drawHelperRows(cedarBook, cedarDraw.drawId), cedarDraws, cedarAmounts, true);
  const cedarTotalRow = cedarSheet.find((entry) => entry.kind === 'total' && entry.key === 'total')!;
  const cedarBuilt = sheetRowsFor(cedarTotalRow, {
    book: cedarBook, draw: cedarDraw, amounts: cedarAmounts, locked: false, busy: false, drafts: {},
    form: emptyContingencyForm(),
    apply: async () => null, open: () => {}, editForm: () => {}, add: () => {}, discard: () => {},
  })[0]!;
  assert.match(await renderCellText(cedarBuilt.cells.approved), /^\$/);
  assert.match(await renderCellText(cedarBuilt.cells.left), /^\$/);

  // Assembled DrawsScreen on held job shows Billing Held, Billed to date, Contingency held and HeldHistoryFacts,
  // and PoolPane blocks Contingency funding input when held.
  const screenHost = await mount(t, createElement(DrawsScreen, { initialBook: pineBook }));
  const text = screenHost.textContent ?? '';
  assert.match(text, /Billing\s*Held/);
  assert.match(text, /Billed to date\s*\$7,990\.00/);
  assert.match(text, /Contingency\s*held/);
  assert.match(text, /Archived, as recorded/);
  assert.match(text, /Approved in the earlier records/);
  assert.match(text, /Pending, not authorized/);

  const poolHost = await mount(t, createElement(PoolPane, {
    ledger: { label: 'Contingency', fundedCents: null, releasedCents: 0, allocatedCents: null, issuedCents: 0, reservedDraftCents: 0, customerUsedCents: 0, remainingCents: null },
    held: true,
    apply: async () => null,
  }));
  assert.equal(poolHost.querySelectorAll('input').length, 0, 'held PoolPane renders no editable funding input');
  assert.match(poolHost.textContent ?? '', /Contingency funding cannot be set/);

  // Desktop sheet Done checkbox is disabled on held fixed-price/closed lines (preserving checked state on closed p6),
  // AmountCell menu on open held line omits Line item finished while keeping Remainder/percent choices,
  // mobile LineFields omits Reopen/Finish button when finishHeld, and CustomerDraws hides add/reverse controls on held books.
  const closedP6Row = pineSheet.find((entry) => entry.kind === 'line' && entry.line.lineId === 'p6')!;
  const openP3Row = pineSheet.find((entry) => entry.kind === 'line' && entry.line.lineId === 'p3')!;
  const sheetCtx = {
    book: pineBook, draw: pineDraw, amounts: pineAmounts, locked: false, busy: false, drafts: {},
    form: emptyContingencyForm(),
    apply: async () => null, open: () => {}, editForm: () => {}, add: () => {}, discard: () => {},
    requestLineFinish: () => {},
  };
  const p6Built = sheetRowsFor(closedP6Row, sheetCtx)[0]!;
  const p6DoneHost = await mount(t, createElement('div', null, p6Built.cells.done as React.ReactNode));
  const p6Checkbox = p6DoneHost.querySelector('input[type="checkbox"]') as unknown as { checked: boolean; disabled: boolean; title: string };
  assert.equal(p6Checkbox.checked, true, 'carried closed p6 remains visibly checked');
  assert.equal(p6Checkbox.disabled, true, 'carried closed p6 checkbox is disabled while held');
  assert.match(p6Checkbox.title, /Billing on this job is held/i);

  const draftStore = { drafts: {}, setDraft: () => {}, updateDraft: () => {} };
  const p3Built = sheetRowsFor(openP3Row, sheetCtx)[0]!;
  const p3AmountHost = await mount(t, createElement(DraftContext.Provider, { value: draftStore }, p3Built.cells['draw:pine-draw-4'] as React.ReactNode));
  const p3MenuText = p3AmountHost.textContent ?? '';
  assert.match(p3MenuText, /Remainder/);
  assert.equal(p3MenuText.includes('Line item finished'), false, 'held AmountCell menu omits Line item finished');
  assert.equal(p3MenuText.includes('Line finished'), false, 'held AmountCell menu omits Line finished');

  const mobileFieldsHost = await mount(t, createElement(DraftContext.Provider, { value: draftStore }, createElement(LineFields, {
    row: (closedP6Row as Extract<typeof closedP6Row, { kind: 'line' }>).line,
    drawId: pineDraw.drawId, locked: false, busy: false, apply: async () => null, costPlusJob: false,
    requestLineFinish: () => {}, finishHeld: true,
  })));
  assert.equal(mobileFieldsHost.textContent?.includes('Reopen line'), false, 'held mobile LineFields omits Reopen line');
  assert.equal(mobileFieldsHost.textContent?.includes('Line item finished'), false, 'held mobile LineFields omits Line item finished');

  const heldCustomerHost = await mount(t, createElement(CustomerDraws, {
    book: pineBook, revision: 1, owner: true, busy: false, apply: async () => null, visible: true,
  }));
  assert.equal(heldCustomerHost.innerHTML, '', 'held book with no customer draws renders no CustomerDraws controls');

  const heldWithHistoricCustomer: DrawBook = {
    ...pineBook,
    customerDraws: [{
      customerDrawId: 'cd-hist-ui', sourceLineId: 'p8', sourceLabel: 'Synthetic p8', amountCents: 2500,
      description: 'Synthetic historic draw', date: '2026-11-01',
      actor: { kind: 'agent', label: 'Synthetic' }, at: '2026-12-07T12:00:00.000Z', requestId: 'hist-ui-1',
    }],
  };
  const heldHistoricHost = await mount(t, createElement(CustomerDraws, {
    book: heldWithHistoricCustomer, revision: 1, owner: true, busy: false, apply: async () => null, visible: true,
  }));
  assert.match(heldHistoricHost.textContent ?? '', /Synthetic historic draw/);
  assert.equal(heldHistoricHost.querySelector('select[aria-label="Add customer draw from"]'), null, 'held historic CustomerDraws omits Add selector');
  assert.equal(heldHistoricHost.textContent?.includes('Reverse'), false, 'held historic CustomerDraws omits Reverse button');

  // Ordinary unheld Cedar keeps enabled Finish checkbox and CustomerDraws selector.
  const cedarRoofRow = cedarSheet.find((entry) => entry.kind === 'line' && entry.line.lineId === 'roof')!;
  const cedarRoofBuilt = sheetRowsFor(cedarRoofRow, {
    book: cedarBook, draw: cedarDraw, amounts: cedarAmounts, locked: false, busy: false, drafts: {},
    form: emptyContingencyForm(),
    apply: async () => null, open: () => {}, editForm: () => {}, add: () => {}, discard: () => {},
    requestLineFinish: () => {},
  })[0]!;
  const cedarDoneHost = await mount(t, createElement('div', null, cedarRoofBuilt.cells.done as React.ReactNode));
  assert.equal((cedarDoneHost.querySelector('input[type="checkbox"]') as unknown as { disabled: boolean }).disabled, false, 'ordinary Cedar Done checkbox stays enabled');
  const cedarCustomerHost = await mount(t, createElement(CustomerDraws, {
    book: cedarBook, revision: 1, owner: true, busy: false, apply: async () => null, visible: true,
  }));
  assert.ok(cedarCustomerHost.querySelector('select[aria-label="Add customer draw from"]'), 'ordinary Cedar keeps Add customer draw selector');
});

test('PreviewScreen, ContractBar, EstimateHeaderFacts and JobPage distinguish held historic basis and block active signing/contract UI', async (t) => {
  const { store, run, pineBook } = seedStore(t);

  // 1. ContractBar state on held standing blocks Record signed, Attach, Void, and Keep contract.
  const heldStanding = ok(run('contract.read', { jobId: pineJobId })) as any;
  const barState = contractBarState(heldStanding);
  assert.equal(barState.label, 'Billing held · signing unavailable');
  assert.equal(barState.action, null);

  // 2. Assembled PreviewScreen on Contract view for Pine held job: never calls paper.contract, renders held note,
  //    renders no ContractPaper or Record signed or Keep contract or enabled Print/Download button.
  const opsCalled: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const path = String(url);
    const match = /^\/api\/operations\/(.+)$/.exec(path);
    assert.ok(match, `unexpected fetch ${path}`);
    const op = match[1]!;
    opsCalled.push(op);
    assert.notEqual(op, 'paper.contract', 'held PreviewScreen must not fetch paper.contract for an unkept draft');
    const body = JSON.parse(String(init?.body ?? '{}')) as { input?: Record<string, unknown> };
    const answer = run(op, body.input ?? {});
    return new Response(JSON.stringify(answer), { status: answer.ok ? 200 : 422, headers: { 'content-type': 'application/json' } });
  });

  const job = store.readJob(pineJobId)!;
  const localRecord: LocalRecord = {
    snapshot: job.snapshot,
    baseRevision: job.revision,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'synced',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 1,
    stored: true,
    browserSaveError: false,
  };
  const previewHost = await mount(t, createElement(PreviewScreen, {
    record: localRecord,
    unsavedEdit: false,
    loadRefreshSettled: true,
    refreshSavedCopy: async () => {},
    isCurrent: () => true,
    onPin: () => {},
    view: 'contract',
    onViewChange: () => {},
  }));

  await waitFor(
    () => Boolean(previewHost.querySelector('[data-contract-held]')),
    () => `held contract note to render (content: ${previewHost.textContent})`,
  );
  const previewText = previewHost.textContent ?? '';
  assert.match(previewText, /Historic estimate · billing held/);
  assert.match(previewText, /Billing held · signing unavailable/);
  assert.match(previewText, /no new contract is prepared or signed against this carried estimate/);
  assert.equal(previewHost.querySelector('[data-packet="contract"]'), null, 'no operative ContractPaper rendered');
  assert.equal(previewHost.querySelector('[data-contract-keep]'), null, 'no Keep contract controls rendered');
  const buttons = [...previewHost.querySelectorAll('button')];
  assert.equal(buttons.some((button) => button.textContent?.includes('Record signed')), false, 'no Record signed button');
  const printBtn = buttons.find((button) => button.textContent === 'Print');
  assert.ok(printBtn?.disabled, 'Print button stays disabled on held contract view');
  assert.equal(opsCalled.includes('paper.contract'), false);

  // 3. EstimateHeaderFacts and JobPage visibly distinguish held historic estimate from active acceptance.
  const estHost = await mount(t, createElement(EstimateHeaderFacts, {
    draft: job.snapshot.draft!,
    locked: true,
    billingHeld: true,
    previouslyAccepted: true,
    onChange: () => {},
  }));
  assert.match(estHost.textContent ?? '', /Historic estimate · billing held/);
  assert.equal(estHost.textContent?.includes('Accepted, locked'), false);

  const jobHost = await mount(t, createElement(JobPage, {
    record: localRecord,
    standing: { kind: 'accepted', state: { book: pineBook, revision: 1, invoices: {} }, source: 'server' },
    stage: 'accepted',
    schedule: null,
    onStart: () => {},
    onDetail: () => {},
    onOpen: async () => {},
    onRemove: async () => {},
    onAttach: async () => {},
    preview: null,
    fileError: '',
  }));
  const jobText = jobHost.textContent ?? '';
  assert.match(jobText, /Historic estimate · held/);
  assert.match(jobText, /BillingHeld/);
  assert.match(jobText, /Billed to date\$8,390\.00/);
  assert.equal(jobText.includes('Left'), false);
});

test('held Estimate footer and held Draws issue guidance avoid contradictory accepted/signing instructions while keeping ordinary case unchanged', async (t) => {
  const { store, run, pineBook, cedarBook } = seedStore(t);

  // 1. Held Draws issue guidance: underlying issueBlockers keeps carried_billing_held and contract_not_signed,
  //    while the rendered DrawsScreen / DrawSummary UI puts the billing-held explanation first and suppresses
  //    "Record the contract as signed before issuing this Draw."
  const heldBlockers = issueBlockers(pineBook, 'pine-draw-4');
  assert.ok(heldBlockers.includes('carried_billing_held'), 'underlying held blockers retain carried_billing_held');
  assert.ok(heldBlockers.includes('contract_not_signed'), 'underlying held blockers retain contract_not_signed');
  const heldVisible = visibleIssueReasons(pineBook, heldBlockers);
  assert.equal(heldVisible[0], 'carried_billing_held');
  assert.equal(heldVisible.includes('contract_not_signed'), false);

  const heldScreenHost = await mount(t, createElement(DrawsScreen, { initialBook: pineBook }));
  const heldItems = [...heldScreenHost.querySelectorAll('.issue-blockers li')].map((el) => el.textContent ?? '');
  assert.ok(heldItems.length > 0, 'held draft renders issue guidance');
  assert.match(heldItems[0]!, /Billing on this job is held: its history was carried from earlier records, and its contract and funding basis are not yet approved\./);
  assert.equal(heldItems.some((text) => text.includes('Record the contract as signed')), false, 'held draft suppresses contradictory signing guidance');
  const heldIssueBtn = [...heldScreenHost.querySelectorAll('button')].find((btn) => btn.textContent?.includes('Issue Draw')) as unknown as { disabled: boolean } | undefined;
  assert.equal(heldIssueBtn?.disabled, true, 'held Issue Draw button stays disabled');

  // Ordinary unsigned Cedar draft keeps "Record the contract as signed before issuing this Draw."
  const ordinarySummaryHost = await mount(t, createElement(DrawSummary, {
    book: cedarBook,
    draw: cedarBook.draws.find((draw) => draw.drawId === 'draw-4')!,
    locked: false,
    pending: {},
    draftControls: null,
  }));
  const ordinaryItems = [...ordinarySummaryHost.querySelectorAll('.issue-blockers li')].map((el) => el.textContent ?? '');
  assert.ok(ordinaryItems.includes('Record the contract as signed before issuing this Draw.'), 'ordinary unsigned draft keeps signing guidance');

  // 2. Held vs ordinary Estimate footer status in the actual AppShell status footer (including 360px phoneFooterItems).
  const pineLock = ok(run('estimate.lock_status', { jobId: pineJobId })) as { locked: boolean; billingHeld?: boolean };
  const cedarLock = ok(run('estimate.lock_status', { jobId: cedarJobId })) as { locked: boolean; billingHeld?: boolean };
  assert.equal(estimateLockFooterLabel(pineLock), 'Historic estimate · billing held');
  assert.equal(estimateLockFooterLabel({ locked: false, billingHeld: true }), 'Unlocked working copy · billing held');
  assert.equal(estimateLockFooterLabel(cedarLock), 'Accepted estimate');
  assert.equal(estimateLockFooterLabel({ locked: false }), 'Unlocked working copy');
  assert.equal(estimateLockFooterLabel(null), 'Acceptance status unavailable');

  const pineJob = store.readJob(pineJobId)!;
  const savedRecord: LocalRecord = {
    snapshot: pineJob.snapshot,
    baseRevision: pineJob.revision,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'synced',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 1,
    stored: true,
    browserSaveError: false,
  };
  const baseStatus = estimateStatus(savedRecord, false, true, () => {}, false);
  const heldLabel = estimateLockFooterLabel(pineLock);
  const heldFooterItem = { ...baseStatus, short: `${heldLabel} · ${baseStatus.short}`, detail: `${heldLabel}. ${baseStatus.detail}` };
  assert.equal(heldFooterItem.state, baseStatus.state, 'held footer preserves saved state');
  assert.equal(heldFooterItem.tone, baseStatus.tone, 'held footer preserves tone');
  assert.equal(phoneFooterItems([heldFooterItem]).visible[0]?.short, 'Historic estimate · billing held · Saved');

  t.after(async () => { await act(async () => { removeStatusItem('estimate'); }); });
  setStatusItem(heldFooterItem);
  const shellHost = await mount(t, createElement(AppShell, {
    route: { name: 'estimate', jobId: pineJobId },
    jobId: pineJobId,
    customer: pineJob.snapshot.customerName,
    stage: { hasEstimate: true, accepted: true, toConfirm: null },
    jobCount: 2,
    title: 'Estimate',
    showJobTabs: true,
    children: createElement('div', null, 'Estimate body'),
  }));
  const footerText = shellHost.querySelector('footer')?.textContent ?? '';
  assert.match(footerText, /Historic estimate · billing held · Saved/);
  assert.equal(footerText.includes('Accepted estimate'), false, 'held Estimate footer never says Accepted estimate');

  // Ordinary Estimate footer keeps "Accepted estimate · Saved".
  const ordinaryLabel = estimateLockFooterLabel(cedarLock);
  const ordinaryFooterItem = { ...baseStatus, short: `${ordinaryLabel} · ${baseStatus.short}`, detail: `${ordinaryLabel}. ${baseStatus.detail}` };
  await act(async () => { setStatusItem(ordinaryFooterItem); });
  const ordinaryFooterText = shellHost.querySelector('footer')?.textContent ?? '';
  assert.match(ordinaryFooterText, /Accepted estimate · Saved/);
});

test('real held import integrates with the named-draft preservation guard: carried draft locks while draft: null allows scratch draft Delete draft on desktop and narrow', async (t) => {
  // 1. Real Pine import WITH carried draft `pine-draw-4`: Delete draft… disabled on `pine-draw-4`, enabled on scratch beside it.
  const withDraft = seedStore(t);
  assert.equal(withDraft.pineBook.transfer?.carriedDraftId, 'pine-draw-4');
  const pineWithScratch = createDraft(withDraft.pineBook, 'pine-scratch');

  narrowViewport = false;
  const carriedHost = await mount(t, createElement(DrawsScreen, { initialBook: pineWithScratch, initialDrawId: 'pine-draw-4' }));
  const carriedDeleteBtn = [...carriedHost.querySelectorAll('button')].find((btn) => btn.textContent?.includes('Delete draft')) as unknown as { disabled: boolean };
  assert.equal(carriedDeleteBtn.disabled, true, 'real imported carried draft disables Delete draft');
  assert.match(carriedHost.textContent ?? '', /Carried draft preserved while billing is held\./);

  const besideHost = await mount(t, createElement(DrawsScreen, { initialBook: pineWithScratch, initialDrawId: 'pine-scratch' }));
  const besideDeleteBtn = [...besideHost.querySelectorAll('button')].find((btn) => btn.textContent?.includes('Delete draft')) as unknown as { disabled: boolean };
  assert.equal(besideDeleteBtn.disabled, false, 'scratch draft beside real imported carried draft keeps Delete draft enabled');
  assert.equal((besideHost.textContent ?? '').includes('Carried draft preserved while billing is held.'), false);

  // 2. Real Pine import WITH `draft: null` (`carriedDraftId: null`): newly created scratch draft keeps Delete draft… enabled on desktop & narrow.
  const withoutDraft = seedStore(t, { noDraft: true });
  assert.equal(withoutDraft.pineBook.transfer?.carriedDraftId, null);
  const noDraftScratch = createDraft(withoutDraft.pineBook, 'pine-nodraft-scratch');

  for (const narrow of [false, true]) {
    narrowViewport = narrow;
    t.after(() => { narrowViewport = false; });
    const host = await mount(t, createElement(DrawsScreen, { initialBook: noDraftScratch, initialDrawId: 'pine-nodraft-scratch' }));
    const deleteBtn = [...host.querySelectorAll('button')].find((btn) => btn.textContent?.includes('Delete draft')) as unknown as { disabled: boolean };
    assert.equal(deleteBtn.disabled, false, `real draft:null held import keeps scratch Delete draft enabled (narrow=${narrow})`);
    assert.equal((host.textContent ?? '').includes('Carried draft preserved while billing is held.'), false);
  }
});
