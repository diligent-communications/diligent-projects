// Draws Sheet print path tests:
// Proves that the Draws Sheet renders a complete, multi-page-safe printable sheet on held carried drafts,
// held scratch drafts, many-line held sheets (60+ lines), and ordinary drafts/issued Draws at both desktop
// and narrow viewports, while keeping screen geometry unchanged, suppressing unapproved totals on held jobs,
// preserving existing held and draft wording, and leaving held Packet refusal and ordinary Packet printing unchanged.
// Synthetic fixtures only.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import {
  cedarEstimateImport,
  cedarHistory,
  cedarJobId,
  files,
  pineEstimateImport,
  pineHeldHistory,
  pineJobId,
} from '../../checks/history-transfer-fixture.ts';
import { sampleBusiness } from '../../checks/paper-fixture.ts';
import { drawsStoreFor } from '../../server/draws-store.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation, type OperationAnswer } from '../../server/operations.ts';
import { createDraft, drawHelperRows } from './engine.ts';
import { drawNumbers, drawSheetRows, pendingDrawNumber } from './draws-sheet.ts';
import {
  PRINT_MAX_NUMERIC_WIDTH_PX,
  PRINT_MIN_ITEM_WIDTH_PX,
  formatPrintDrawRange,
  planDrawsSheetPrint,
} from './draws-sheet-print.ts';
import type { Draw, DrawBook } from './model.ts';
import { groupLinesForPacket } from './packet.ts';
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

function seedBooks(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-draw-sheet-print-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const run = (name: string, input: Record<string, unknown>) =>
    runOperation(store, name, input, { kind: 'agent', label: 'Synthetic sheet print test' }, () => '2026-12-07T12:00:00.000Z', () => '2026-12-07', true);
  ok(run('billing.update_settings', { baseRevision: 1, requestId: 'settings-1', business: sampleBusiness }));

  const pineRev = ok(run('estimate.import', pineEstimateImport())).revision as number;
  ok(run('draws.keep_history_original', {
    jobId: pineJobId,
    sha256: files.d2!.document.sha256,
    byteLength: files.d2!.document.byteLength,
    documentBase64: files.d2!.bytes.toString('base64'),
  }));
  const pineHist = pineHeldHistory();
  const pineDigest = ok(run('draws.check_history', { jobId: pineJobId, expectedEstimateRevision: pineRev, history: pineHist })).historyDigest;
  ok(run('draws.import_history', { jobId: pineJobId, requestId: 'import-pine-1', expectedEstimateRevision: pineRev, reviewedDigest: pineDigest, history: pineHist }));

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
    run,
    pineBook: structuredClone(drawsStoreFor(store).read(pineJobId)!.book) as DrawBook,
    cedarBook: structuredClone(drawsStoreFor(store).read(cedarJobId)!.book) as DrawBook,
  };
}

function buildManyLineHeldBook(base: DrawBook, lineCount: number): DrawBook {
  const book = structuredClone(base);
  const categoryCount = 6;
  book.categories = Array.from({ length: categoryCount }, (_, index) => ({
    categoryId: `cat-${index + 1}`,
    code: String(index + 1).padStart(2, '0'),
    name: `Synthetic Category ${index + 1}`,
  }));
  book.lines = Array.from({ length: lineCount }, (_, index) => {
    const n = index + 1;
    const categoryId = `cat-${(index % categoryCount) + 1}`;
    return {
      lineId: `many-${n}`,
      categoryId,
      label: `Synthetic work line ${n}`,
      approvedCents: 100000 + n * 100,
      markupBps: 2000,
      manualCostCents: null,
      overrideCostCents: null,
      costCode: null,
      done: n % 5 === 0,
    };
  });
  book.changeOrders = [];
  const draw1Entries = book.lines.map((line, index) => ({
    lineId: line.lineId,
    currentCents: 25000 + (index + 1) * 10,
    percentCompleteBps: null,
  }));
  const draw4Entries = book.lines.map((line, index) => ({
    lineId: line.lineId,
    currentCents: (index + 1) * 125,
    percentCompleteBps: null,
    note: index === 0 ? 'First line working note' : index === lineCount - 1 ? 'Last line working note' : undefined,
  }));
  const draw1Charge = draw1Entries.reduce((sum, entry) => sum + entry.currentCents, 0);
  const totalApproved = book.lines.reduce((sum, line) => sum + line.approvedCents, 0);
  book.draws = [
    {
      drawId: 'many-draw-1',
      status: 'issued',
      entries: draw1Entries,
      contingencyRows: [],
      issue: {
        drawNumber: 1,
        chargeId: 'many-charge-1',
        requestId: 'many-req-1',
        issuedAt: '2026-11-01T12:00:00.000Z',
        actor: { kind: 'agent', label: 'Synthetic test' },
        original: { unavailable: true, sourceRevision: 'synthetic-many-1', evidence: 'Synthetic many-line archive' },
        snapshot: {
          schema: 'draw-packet/v2',
          jobId: book.jobId,
          jobLabel: book.jobLabel,
          customerLabel: book.customerLabel,
          drawId: 'many-draw-1',
          drawNumber: 1,
          chargeId: 'many-charge-1',
          issuedAt: '2026-11-01T12:00:00.000Z',
          issueDate: '2026-11-01',
          digest: '0'.repeat(64),
          taxRateBps: null,
          amountsIncludeTax: true,
          groups: book.categories.map((cat) => ({
            categoryId: cat.categoryId,
            code: cat.code,
            heading: cat.name,
            lines: book.lines
              .filter((line) => line.categoryId === cat.categoryId)
              .map((line) => {
                const currentCents = draw1Entries.find((entry) => entry.lineId === line.lineId)!.currentCents;
                return {
                  lineId: line.lineId,
                  label: line.label,
                  approvedCents: line.approvedCents,
                  priorCents: 0,
                  currentCents,
                  remainingCents: line.approvedCents - currentCents,
                  done: line.done,
                };
              }),
          })),
          changeOrders: [],
          contingency: { label: book.contingency.label, fundedCents: 0, priorIssuedCents: 0, currentCents: 0, remainingAfterCents: 0, rows: [] },
          charges: [{ kind: 'fixed-price', amountCents: draw1Charge }],
          totals: {
            contractCents: totalApproved,
            fixedPrice: { approvedCents: totalApproved, priorCents: 0, currentCents: draw1Charge, remainingCents: totalApproved - draw1Charge },
            fixedPriceCurrentCents: draw1Charge,
            contingencyCurrentCents: 0,
            priorBilledCents: 0,
            subtotalCents: null,
            taxableCents: 0,
            taxCents: null,
            customerChargeCents: draw1Charge,
            balanceCents: totalApproved - draw1Charge,
          },
        },
      },
    },
    {
      drawId: 'many-draw-2',
      status: 'draft',
      entries: draw4Entries,
      contingencyRows: [
        { rowId: 'many-c1', description: 'Synthetic extra cleanup', amountCents: 3456, attributedLineId: null, costCode: '99.1', taxable: true },
      ],
      issue: null,
    },
  ];
  book.transfer = {
    ...book.transfer!,
    billingHold: { reason: 'contract_and_funding_basis_pending', at: '2026-12-07T12:00:00.000Z' },
    carriedDraftId: 'many-draw-2',
  };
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

async function waitFor(predicate: () => boolean, label: () => string) {
  for (let i = 0; i < 60; i += 1) {
    if (predicate()) return;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  }
  assert.fail(`Timed out waiting for ${label()}`);
}

function cellTexts(row: { querySelectorAll(selector: string): Iterable<{ textContent: string | null }> }): string[] {
  return [...row.querySelectorAll('th, td')].map((cell) => (cell.textContent ?? '').trim().replace(/\s+/g, ' '));
}

test('CSS keeps the print-only sheet hidden on screen, shows it cleanly in print with landscape pagination, and preserves packet print rules', () => {
  const css = readFileSync(join(root, 'src/draws/draws.css'), 'utf8');
  const printStart = css.indexOf('@media print');
  assert.ok(printStart > 0, 'draws.css has @media print');
  const screenCss = css.slice(0, printStart);
  const printCss = css.slice(printStart);

  // Screen geometry unchanged: printable sheet is hidden on screen.
  assert.match(screenCss, /\.draws-screen \.draws-sheet-print\s*\{\s*display:\s*none;\s*\}/);

  // Existing packet print rules remain intact.
  assert.match(printCss, /@page\s*\{\s*size:\s*letter;\s*margin:\s*0\.75in;\s*\}/);
  assert.match(printCss, /\.draws-screen \.sheet-grid[^{]*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(printCss, /\.draws-screen \.draws-table\s*\{\s*display:\s*table;\s*width:\s*100%;\s*\}/);

  // Printable sheet turns on in print, uses a named landscape page without touching default @page, and stays hidden if a packet is present.
  assert.match(printCss, /@page\s+draws-sheet\s*\{\s*size:\s*letter landscape;\s*margin:\s*0\.5in;\s*\}/);
  assert.match(printCss, /\.draws-screen \.draws-sheet-print\s*\{[^}]*display:\s*block;[^}]*page:\s*draws-sheet;/);
  assert.match(printCss, /\.draws-screen:has\(\.draw-packet\)\s*\.draws-sheet-print,\s*\.draws-screen:has\(\.draws-paper\)\s*\.draws-sheet-print,\s*\.draws-screen:has\(\.draws-invoice\)\s*\.draws-sheet-print\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(printCss, /\.draws-sheet-print-table\s+td\.draws-num[^{]*\{[^}]*text-align:\s*right;[^}]*white-space:\s*nowrap;/);

  // Wide-sheet page-break and readable-width invariants in print CSS.
  assert.match(printCss, /\.draws-screen \.draws-sheet-print-section \+ \.draws-sheet-print-section\s*\{[^}]*break-before:\s*page;[^}]*page-break-before:\s*always;/);
  assert.match(printCss, /\.draws-screen \.draws-sheet-print-section-head\s*\{[^}]*break-after:\s*avoid;[^}]*page-break-after:\s*avoid;/);
  assert.match(printCss, /\.draws-screen \.draws-sheet-print-table thead th\.draws-sheet-print-item\s*\{\s*min-width:\s*2\.3in;\s*\}/);
  assert.doesNotMatch(printCss, /\.draws-screen \.draws-sheet-print-notice\s*\{[^}]*\bmargin:\s*0;/);
});

test('held carried draft (Pine) renders complete nonblank printable sheet on desktop and narrow screens with exact amounts, row counts, held/draft wording, and suppressed unapproved totals', async (t) => {
  const { pineBook } = seedBooks(t);

  for (const narrow of [false, true]) {
    narrowViewport = narrow;
    t.after(() => { narrowViewport = false; });
    const host = await mount(t, createElement(DrawsScreen, { initialBook: pineBook, initialDrawId: 'pine-draw-4' }));

    // Screen header affordances unchanged: no new Print button added to ViewHead.
    const buttons = [...host.querySelectorAll('button')].map((btn) => (btn.textContent ?? '').trim());
    assert.equal(buttons.includes('Print'), false, `screen header adds no unsolicited Print button (narrow=${narrow})`);

    // Printable sheet is the single print-visible child of .draws-screen.
    const screen = host.querySelector('.draws-screen')!;
    const hiddenSelectors = ['.no-print', '.sheet-grid', '.draw-summary', '.draws-error.is-banner', '.draws-pending.is-banner', '.draws-invoice-tools', '.vendor-panel'];
    const printVisibleChildren = [...screen.children].filter((el) => !hiddenSelectors.some((sel) => el.matches(sel)));
    assert.equal(printVisibleChildren.length, 1, `exactly one print-visible child in .draws-screen (narrow=${narrow})`);
    const printRoot = printVisibleChildren[0]!;
    assert.ok(printRoot.classList.contains('draws-sheet-print'), `print-visible child is .draws-sheet-print (narrow=${narrow})`);

    // No interactive inputs or empty add rows inside the printable sheet.
    assert.equal(printRoot.querySelectorAll('input, select, button').length, 0, 'printable sheet has no interactive controls');
    assert.equal((printRoot.textContent ?? '').includes('New change order'), false);
    assert.equal((printRoot.textContent ?? '').includes('New charge'), false);

    // Existing held & draft wording preserved verbatim.
    const text = printRoot.textContent ?? '';
    assert.match(text, /Synthetic Pine Customer\s*·\s*200 Synthetic Pine Ln/);
    assert.match(text, /Draw 4, draft/);
    assert.match(text, /Billing is held until a contract and funding basis is approved\. These figures are history from earlier records, not a balance to bill\./);
    assert.match(text, /Carried draft preserved while billing is held\./);
    assert.match(text, /Draft preview — not yet issued\. Nothing here is final until the Draw is issued\./);
    assert.match(text, /Line limits, left amounts and the Contingency balance on a held job are computed from the carried rows only to keep the saved draft within them\. They are not a contract total, a balance or money available to bill\./);
    assert.match(text, /Billed to date \(submitted, not payments\)\s*\$8,390\.00/);
    assert.match(text, /Archived, as recorded/);
    assert.match(text, /Approved in the earlier records/);
    assert.match(text, /Pending, not authorized/);
    assert.match(text, /Archived contract total, never signed\s*\$8,390\.00/);
    assert.match(text, /Opening Contingency cover, additive calculation\s*\$400\.00/);
    assert.match(text, /Change orders debited against opening Contingency\s*−\$390\.00/);
    assert.match(text, /Latest frozen Contingency roll-up\s*−\$60\.00/);
    assert.match(text, /Finished-line releases not yet authorized\s*\$120\.00/);
    assert.match(text, /Owner movement not yet authorized\s*−\$30\.00/);

    // Table headers include every Draw column even when viewport is narrow.
    const headerCells = [...printRoot.querySelectorAll('table.draws-sheet-print-table thead th')].map((th) => (th.textContent ?? '').trim().replace(/\s+/g, ' '));
    assert.deepEqual(
      headerCells.map((h) => h.split(' ')[0]),
      ['Estimate', 'Approved', 'Draw', 'Draw', 'Draw', 'Draw', '%', 'Left', 'Final', 'Difference'],
    );
    assert.ok(printRoot.querySelector('thead th.is-selected-draw')?.textContent?.includes('Draw 4'), 'Draw 4 header is marked selected');

    // Exact row counts: 4 bands (cat 01, item 01.1, Change orders, Contingency) + 10 lines (8 bid + 2 COs) + 3 totals = 17 rows.
    const bodyRows = [...printRoot.querySelectorAll('table.draws-sheet-print-table tbody tr')];
    assert.equal(bodyRows.length, 17, `Pine printable table has all 17 rows (narrow=${narrow})`);
    assert.equal(printRoot.querySelectorAll('tbody tr[data-sheet-print-row="band"]').length, 4);
    assert.equal(printRoot.querySelectorAll('tbody tr[data-sheet-print-row="line"]').length, 10);
    assert.equal(printRoot.querySelectorAll('tbody tr[data-sheet-print-row="total"]').length, 3);

    // Spot-check working line amounts to the cent (p1 includes CO 1's $150.00 billed-in-line adjustment).
    const rowByLineId = (id: string) => cellTexts(printRoot.querySelector(`tbody tr[data-line-id="${id}"]`)!);
    // Columns: [Estimate line, Approved, Draw 1, Draw 2, Draw 3, Draw 4, %, Left, Final, Difference]
    assert.equal(rowByLineId('p1')[1], '$1,150.00');
    assert.equal(rowByLineId('p1')[2], '$600.00');
    assert.equal(rowByLineId('p1')[3], '$550.00');
    assert.equal(rowByLineId('p1')[5], '$0.00');
    assert.match(rowByLineId('p1')[0]!, /Closed/);
    assert.equal(rowByLineId('p4')[1], '$1,000.00');
    assert.equal(rowByLineId('p4')[5], '$10.00');
    assert.equal(rowByLineId('p5')[5], '$20.00');
    assert.equal(rowByLineId('p6')[5], '$30.00');
    assert.equal(rowByLineId('p7')[5], '$40.00');
    assert.equal(rowByLineId('p8')[5], '$50.00');

    // Existing suppression of unapproved totals remains on all three total rows, while exact per-Draw amounts survive.
    for (const key of ['total', 'change-orders-total', 'whole-job'] as const) {
      const cells = cellTexts(printRoot.querySelector(`tbody tr[data-total-key="${key}"]`)!);
      assert.equal(cells[1], '—', `held ${key} Approved stays suppressed`);
      assert.equal(cells[7], '—', `held ${key} Left stays suppressed`);
      assert.equal(cells[8], '—', `held ${key} Final stays suppressed`);
      assert.equal(cells[9], '—', `held ${key} Difference stays suppressed`);
      if (key === 'total' || key === 'whole-job') {
        assert.equal(cells[2], '$3,500.00', `${key} Draw 1 exact to the cent`);
        assert.equal(cells[3], '$2,550.00', `${key} Draw 2 exact to the cent`);
        assert.equal(cells[4], '$2,340.00', `${key} Draw 3 exact to the cent`);
        assert.equal(cells[5], '$150.00', `${key} Draw 4 exact to the cent`);
      }
    }

    // Selected Draw totals footer matches to the cent.
    const summaryText = printRoot.querySelector('.draws-sheet-print-summary')?.textContent ?? '';
    assert.match(summaryText, /Fixed-price work\s*\$150\.00/);
    assert.match(summaryText, /Customer charge\s*\$150\.00/);
  }
});

test('held scratch draft beside a held carried draft prints working rows and held wording without carried-draft preservation note', async (t) => {
  const { pineBook } = seedBooks(t);
  const withScratch = createDraft(pineBook, 'pine-scratch');
  narrowViewport = false;
  const host = await mount(t, createElement(DrawsScreen, { initialBook: withScratch, initialDrawId: 'pine-scratch' }));
  const printRoot = host.querySelector('.draws-sheet-print')!;
  const text = printRoot.textContent ?? '';
  assert.match(text, /Billing is held until a contract and funding basis is approved\./);
  assert.match(text, /Draft preview — not yet issued\. Nothing here is final until the Draw is issued\./);
  assert.equal(text.includes('Carried draft preserved while billing is held.'), false);
  assert.equal(printRoot.querySelectorAll('tbody tr[data-sheet-print-row="line"]').length, 10);
});

test('many-line held carried draft (60 lines across 6 categories plus Contingency) renders every row and exact cent totals in print', async (t) => {
  const { pineBook } = seedBooks(t);
  const manyBook = buildManyLineHeldBook(pineBook, 60);
  narrowViewport = false;
  const host = await mount(t, createElement(DrawsScreen, { initialBook: manyBook, initialDrawId: 'many-draw-2' }));
  const printRoot = host.querySelector('.draws-sheet-print')!;

  const lineRows = printRoot.querySelectorAll('tbody tr[data-sheet-print-row="line"]');
  const contingencyRows = printRoot.querySelectorAll('tbody tr[data-sheet-print-row="contingency"]');
  const bandRows = printRoot.querySelectorAll('tbody tr[data-sheet-print-row="band"]');
  const totalRows = printRoot.querySelectorAll('tbody tr[data-sheet-print-row="total"]');
  assert.equal(lineRows.length, 60, 'all 60 working lines render in the printable table');
  assert.equal(contingencyRows.length, 1, 'contingency row renders');
  // 6 work categories + Change orders + Contingency = 8 category bands.
  assert.equal(bandRows.length, 8, 'all 8 category bands render');
  assert.equal(totalRows.length, 3, 'all 3 total rows render');

  // Exact cent checks: sum_{n=1..60} n * 125 = 1830 * 125 = 228750 ($2,287.50); plus contingency $34.56 = $2,322.06.
  // Draw 1: sum_{n=1..60} (25000 + n * 10) = 1500000 + 18300 = 1518300 ($15,183.00).
  const firstCells = cellTexts(printRoot.querySelector('tbody tr[data-line-id="many-1"]')!);
  assert.match(firstCells[0]!, /Synthetic work line 1/);
  assert.match(firstCells[0]!, /First line working note/);
  assert.equal(firstCells[3], '$1.25');

  const lastCells = cellTexts(printRoot.querySelector('tbody tr[data-line-id="many-60"]')!);
  assert.match(lastCells[0]!, /Synthetic work line 60/);
  assert.match(lastCells[0]!, /Last line working note/);
  assert.match(lastCells[0]!, /Closed/);
  assert.equal(lastCells[3], '$75.00');

  const linesTotalCells = cellTexts(printRoot.querySelector('tbody tr[data-total-key="total"]')!);
  assert.equal(linesTotalCells[1], '—', 'held many-line Approved total suppressed');
  assert.equal(linesTotalCells[2], '$15,183.00');
  assert.equal(linesTotalCells[3], '$2,287.50');

  const wholeJobCells = cellTexts(printRoot.querySelector('tbody tr[data-total-key="whole-job"]')!);
  assert.equal(wholeJobCells[1], '—', 'held many-line whole-job Approved suppressed');
  assert.equal(wholeJobCells[2], '$15,183.00');
  assert.equal(wholeJobCells[3], '$2,322.06');

  const summaryText = printRoot.querySelector('.draws-sheet-print-summary')?.textContent ?? '';
  assert.match(summaryText, /Fixed-price work\s*\$2,287\.50/);
  assert.match(summaryText, /Contingency\s*\$34\.56/);
  assert.match(summaryText, /Customer charge\s*\$2,322\.06/);
});

test('ordinary unheld draft and issued Draw print working rows with numeric totals and appropriate draft/issued wording', async (t) => {
  const { cedarBook } = seedBooks(t);
  narrowViewport = false;

  // 1. Ordinary draft draw-4
  const draftHost = await mount(t, createElement(DrawsScreen, { initialBook: cedarBook, initialDrawId: 'draw-4' }));
  const draftPrint = draftHost.querySelector('.draws-sheet-print')!;
  const draftText = draftPrint.textContent ?? '';
  assert.match(draftText, /Synthetic Cedar Customer\s*·\s*100 Synthetic Cedar Ln/);
  assert.match(draftText, /Draw 4, draft/);
  assert.match(draftText, /Draft preview — not yet issued\. Nothing here is final until the Draw is issued\./);
  assert.equal(draftText.includes('Billing is held'), false, 'ordinary draft has no billing-held banner');

  // Spot check to the cent: roof $1,494.99, co1 $541.25, contingency r3 $100.00 -> Draw 4 total $2,136.24.
  const roofCells = cellTexts(draftPrint.querySelector('tbody tr[data-line-id="roof"]')!);
  assert.equal(roofCells[1], '$6,494.99');
  assert.equal(roofCells[3], '$2,000.00');
  assert.equal(roofCells[4], '$3,000.00');
  assert.equal(roofCells[5], '$1,494.99');

  const co1Cells = cellTexts(draftPrint.querySelector('tbody tr[data-line-id="co1"]')!);
  assert.equal(co1Cells[1], '$1,082.50');
  assert.equal(co1Cells[3], '$541.25');
  assert.equal(co1Cells[5], '$541.25');

  const r3Cells = cellTexts(draftPrint.querySelector('tbody tr[data-row-id="r3"]')!);
  assert.equal(r3Cells[5], '$100.00');

  // Ordinary job keeps numeric Approved, Left, Final, Difference totals (not suppressed).
  const linesTotal = cellTexts(draftPrint.querySelector('tbody tr[data-total-key="total"]')!);
  assert.equal(linesTotal[1], '$21,283.99');
  assert.equal(linesTotal[5], '$1,494.99');
  assert.equal(linesTotal[7], '$0.00');

  const wholeJob = cellTexts(draftPrint.querySelector('tbody tr[data-total-key="whole-job"]')!);
  assert.equal(wholeJob[1], '$24,366.49');
  assert.equal(wholeJob[5], '$2,136.24');
  assert.match(draftPrint.querySelector('.draws-sheet-print-summary')?.textContent ?? '', /Customer charge\s*\$2,136\.24/);

  // 2. Issued Draw draw-3 omits draft warning and includes submitted metadata.
  const issuedHost = await mount(t, createElement(DrawsScreen, { initialBook: cedarBook, initialDrawId: 'draw-3' }));
  const issuedPrint = issuedHost.querySelector('.draws-sheet-print')!;
  const issuedText = issuedPrint.textContent ?? '';
  assert.equal(issuedText.includes('Draft preview'), false, 'issued Draw sheet omits draft warning');
  assert.match(issuedText, /Submitted .* as Draw 3\./);
  assert.match(issuedPrint.querySelector('.draws-sheet-print-summary')?.textContent ?? '', /Customer charge\s*\$7,240\.00/);
});

test('filtering or Show on the Draws sheet updates the printable rows and notes the active view, and held Final drafts suppress closeout variance', async (t) => {
  const { pineBook } = seedBooks(t);
  narrowViewport = false;
  const host = await mount(t, createElement(DrawsScreen, { initialBook: pineBook, initialDrawId: 'pine-draw-4' }));

  // Switch Show to "Billed on this Draw" — only p4..p8 (5 of 10 lines) carry non-zero amounts on Draw 4.
  const showSelect = host.querySelector('.sheet-choice select') as unknown as { value: string; dispatchEvent(event: unknown): void } | null;
  assert.ok(showSelect, 'Show selector is mounted');
  await act(async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value');
    descriptor?.set?.call(showSelect, 'Billed on this Draw');
    showSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  const printRoot = host.querySelector('.draws-sheet-print')!;
  assert.match(printRoot.querySelector('.draws-sheet-print-head')?.textContent ?? '', /5 of 10 lines · Billed on this Draw/);
  const visibleLineIds = [...printRoot.querySelectorAll('tbody tr[data-sheet-print-row="line"]')].map((row) => row.getAttribute('data-line-id'));
  assert.deepEqual(visibleLineIds, ['p4', 'p5', 'p6', 'p7', 'p8']);

  // Held Final draft suppresses operative closeout Variance while still printing working rows cleanly.
  const heldFinal = structuredClone(pineBook);
  heldFinal.draws.find((entry) => entry.drawId === 'pine-draw-4')!.final = true;
  const finalHost = await mount(t, createElement(DrawsScreen, { initialBook: heldFinal, initialDrawId: 'pine-draw-4' }));
  const finalPrint = finalHost.querySelector('.draws-sheet-print')!;
  assert.match(finalPrint.querySelector('.draws-sheet-print-head')?.textContent ?? '', /Draw 4, draft, Final/);
  const finalSummary = finalPrint.querySelector('.draws-sheet-print-summary')?.textContent ?? '';
  assert.match(finalSummary, /Customer charge\s*\$150\.00/);
  assert.equal(finalSummary.includes('Variance'), false, 'held Final draft suppresses operative closeout Variance');
});

test('held Packet refusal and ordinary Packet preview remain completely unchanged and do not render the print sheet', async (t) => {
  const { run, pineBook, cedarBook } = seedBooks(t);
  narrowViewport = false;

  // 1. Held Pine draft -> switch to Packet: refuses generation with exact wording, zero fetches, no .draws-sheet-print.
  const heldCalls: string[] = [];
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0]) => {
    heldCalls.push(String(url));
    assert.fail(`held Packet must not fetch ${String(url)}`);
  });
  const pineHost = await mount(t, createElement(DrawsScreen, { initialBook: pineBook, initialDrawId: 'pine-draw-4' }));
  assert.ok(pineHost.querySelector('.draws-sheet-print'), 'sheet view has printable sheet');
  const pinePacketBtn = [...pineHost.querySelectorAll('button')].find((b) => b.textContent === 'Packet') as { click(): void };
  await act(async () => { pinePacketBtn.click(); });
  assert.equal(pineHost.querySelector('.draws-sheet-print'), null, 'Packet view removes .draws-sheet-print');
  assert.match(
    pineHost.querySelector('[role="note"]')?.textContent ?? '',
    /Billing on this job is held until a contract and funding basis is approved, so no packet is prepared for this draft\./,
  );
  assert.equal(pineHost.querySelector('.paper-preview'), null);
  assert.deepEqual(heldCalls, []);
  fetchMock.mock.restore();

  // 2. Ordinary Cedar draft -> switch to Packet: renders .paper-preview and Download PDF, removes .draws-sheet-print.
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const name = String(url).replace(/^\/api\/operations\//, '');
    const body = JSON.parse(String(init?.body)) as { input?: Record<string, unknown> };
    return new Response(JSON.stringify(run(name, body.input ?? {})), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const cedarHost = await mount(t, createElement(DrawsScreen, { initialBook: cedarBook, initialDrawId: 'draw-4' }));
  const cedarPacketBtn = [...cedarHost.querySelectorAll('button')].find((b) => b.textContent === 'Packet') as { click(): void };
  await act(async () => { cedarPacketBtn.click(); });
  await waitFor(() => cedarHost.querySelectorAll('.paper-preview svg').length > 0, () => 'ordinary Cedar Packet preview');
  assert.equal(cedarHost.querySelector('.draws-sheet-print'), null, 'ordinary Packet view removes .draws-sheet-print');
  assert.equal([...cedarHost.querySelectorAll('button')].some((b) => b.textContent === 'Download PDF'), true);
});

function buildWideSyntheticBook(
  base: DrawBook,
  options: {
    drawCount: number;
    extraUnnumberedDrafts?: number;
    lineCount?: number;
    largeAmounts?: boolean;
    longLabels?: boolean;
    held?: boolean;
    costPlus?: boolean;
    perLineBaseCents?: number;
  },
): DrawBook {
  const {
    drawCount,
    extraUnnumberedDrafts = 0,
    lineCount = 12,
    largeAmounts = false,
    longLabels = false,
    held = true,
    costPlus = false,
    perLineBaseCents,
  } = options;
  const book = structuredClone(base);
  book.pricing = costPlus ? 'cost_plus' : 'fixed_price';
  book.categories = [
    { categoryId: 'wide-cat-1', code: '01', name: 'Synthetic Structural and Envelope Work' },
    { categoryId: 'wide-cat-2', code: '02', name: 'Synthetic Mechanical, Electrical, and Finishes' },
  ];
  const baseLineCents = perLineBaseCents ?? (largeAmounts ? 123_456_789 : 18_500_00);
  book.lines = Array.from({ length: lineCount }, (_, index) => {
    const n = index + 1;
    const categoryId = index < Math.ceil(lineCount / 2) ? 'wide-cat-1' : 'wide-cat-2';
    const label = longLabels
      ? `Synthetic Estimate Line ${n} — Engineered structural framing, weather barrier, flashing, and finish trim assembly`
      : `Synthetic work line ${n}`;
    return {
      lineId: `wide-line-${n}`,
      categoryId,
      pricing: costPlus ? 'cost_plus' : 'fixed_price',
      label,
      approvedCents: baseLineCents + n * (largeAmounts ? 10_000_00 : 25_000),
      markupBps: 2000,
      manualCostCents: null,
      overrideCostCents: null,
      costCode: null,
      done: n === 1,
    };
  });
  book.changeOrders = [];
  const issuedCount = Math.max(0, drawCount - 1);
  const draws: Draw[] = [];
  const totalApproved = book.lines.reduce((sum, line) => sum + line.approvedCents, 0);
  const billedSoFar = new Map<string, number>();

  for (let d = 1; d <= drawCount; d += 1) {
    const isDraft = d > issuedCount;
    const entries = book.lines.map((line, idx) => {
      const prior = billedSoFar.get(line.lineId) ?? 0;
      const step = largeAmounts
        ? (idx === 0 && d === 1 ? 123_456_789 : Math.floor((line.approvedCents - prior) / Math.max(1, drawCount - d + 2)))
        : (d * 10_000 + (idx + 1) * 325);
      const currentCents = Math.max(0, Math.min(step, Math.max(0, line.approvedCents - prior)));
      billedSoFar.set(line.lineId, prior + currentCents);
      return {
        lineId: line.lineId,
        currentCents,
        percentCompleteBps: null,
        note: isDraft && idx === 0 && longLabels
          ? 'Synthetic long working note confirming site inspection, phased delivery, and verified schedule progress'
          : undefined,
      };
    });
    const drawCharge = entries.reduce((sum, entry) => sum + entry.currentCents, 0);
    const drawId = `wide-draw-${d}`;
    if (isDraft) {
      draws.push({
        drawId,
        status: 'draft',
        entries,
        contingencyRows: [
          {
            rowId: `wide-cont-${d}`,
            description: longLabels
              ? 'Synthetic field contingency adjustment for additional temporary weather protection'
              : 'Synthetic extra cleanup',
            amountCents: largeAmounts ? 1_234_567 : 12_500,
            attributedLineId: null,
            costCode: '99.1',
            taxable: true,
          },
        ],
        issue: null,
      });
    } else {
      draws.push({
        drawId,
        status: 'issued',
        entries,
        contingencyRows: [],
        issue: {
          drawNumber: d,
          chargeId: `wide-charge-${d}`,
          requestId: `wide-req-${d}`,
          issuedAt: `2026-11-${String(Math.min(28, d)).padStart(2, '0')}T12:00:00.000Z`,
          actor: { kind: 'agent', label: 'Synthetic wide test' },
          original: held ? { unavailable: true, sourceRevision: `synthetic-wide-${d}`, evidence: 'Synthetic wide archive' } : undefined,
          snapshot: {
            schema: 'draw-packet/v2',
            jobId: book.jobId,
            jobLabel: book.jobLabel,
            customerLabel: book.customerLabel,
            drawId,
            drawNumber: d,
            chargeId: `wide-charge-${d}`,
            issuedAt: `2026-11-${String(Math.min(28, d)).padStart(2, '0')}T12:00:00.000Z`,
            issueDate: `2026-11-${String(Math.min(28, d)).padStart(2, '0')}`,
            digest: String(d).padStart(64, '0'),
            taxRateBps: null,
            amountsIncludeTax: true,
            groups: book.categories.map((cat) => ({
              categoryId: cat.categoryId,
              code: cat.code,
              heading: cat.name,
              lines: book.lines
                .filter((line) => line.categoryId === cat.categoryId)
                .map((line) => {
                  const currentCents = entries.find((entry) => entry.lineId === line.lineId)!.currentCents;
                  return {
                    lineId: line.lineId,
                    label: line.label,
                    approvedCents: line.approvedCents,
                    priorCents: 0,
                    currentCents,
                    remainingCents: Math.max(0, line.approvedCents - currentCents),
                    done: line.done,
                  };
                }),
            })),
            changeOrders: [],
            contingency: { label: book.contingency.label, fundedCents: 0, priorIssuedCents: 0, currentCents: 0, remainingAfterCents: 0, rows: [] },
            charges: [{ kind: costPlus ? 'cost-plus' : 'fixed-price', amountCents: drawCharge }],
            totals: {
              contractCents: totalApproved,
              fixedPrice: { approvedCents: totalApproved, priorCents: 0, currentCents: drawCharge, remainingCents: Math.max(0, totalApproved - drawCharge) },
              fixedPriceCurrentCents: costPlus ? 0 : drawCharge,
              contingencyCurrentCents: 0,
              priorBilledCents: 0,
              subtotalCents: null,
              taxableCents: 0,
              taxCents: null,
              customerChargeCents: drawCharge,
              balanceCents: Math.max(0, totalApproved - drawCharge),
            },
          },
        },
      });
    }
  }

  for (let extra = 1; extra <= extraUnnumberedDrafts; extra += 1) {
    draws.push({
      drawId: `wide-extra-draft-${extra}`,
      status: 'draft',
      entries: book.lines.map((line) => ({ lineId: line.lineId, currentCents: 0, percentCompleteBps: null })),
      contingencyRows: [],
      issue: null,
    });
  }

  book.draws = draws;
  if (held) {
    book.transfer = {
      ...book.transfer!,
      billingHold: { reason: 'contract_and_funding_basis_pending', at: '2026-12-07T12:00:00.000Z' },
      carriedDraftId: `wide-draw-${drawCount}`,
    };
  } else {
    delete book.transfer;
  }
  return book;
}

function planForBook(book: DrawBook, drawId: string) {
  const orderedDraws = sheetDraws(book);
  const numbers = drawNumbers(orderedDraws);
  const amounts = drawColumnAmounts(book, orderedDraws);
  const draw = book.draws.find((item) => item.drawId === drawId)!;
  const rows = groupLinesForPacket(book, drawHelperRows(book, draw.drawId)).flatMap((group) => group.lines);
  const sheet = drawSheetRows(book, rows, orderedDraws, amounts, draw.status !== 'issued');
  const printableRows = sheet.filter((row) => row.kind !== 'add' && row.kind !== 'change-order-add');
  return planDrawsSheetPrint({
    orderedDraws,
    numbers,
    costPlusJob: book.pricing === 'cost_plus',
    rows: printableRows,
    amounts,
    nextDrawNumber: pendingDrawNumber(orderedDraws),
  });
}

test('normal-width control (Pine and Cedar) keeps unsplit single-table print output with readable Estimate line width', async (t) => {
  const { pineBook, cedarBook } = seedBooks(t);
  for (const [label, book, drawId] of [
    ['Pine', pineBook, 'pine-draw-4'],
    ['Cedar', cedarBook, 'draw-4'],
  ] as const) {
    const plan = planForBook(book, drawId);
    assert.equal(plan.split, false, `${label} stays single-table (unsplit)`);
    assert.equal(plan.compact, false, `${label} stays normal density`);
    assert.equal(plan.sections.length, 1, `${label} has 1 section`);
    assert.ok(plan.sections[0]!.estimatedItemWidthPx >= PRINT_MIN_ITEM_WIDTH_PX, `${label} Estimate line >= ${PRINT_MIN_ITEM_WIDTH_PX}px`);

    const host = await mount(t, createElement(DrawsScreen, { initialBook: book, initialDrawId: drawId }));
    const printRoot = host.querySelector('.draws-sheet-print')!;
    assert.equal(printRoot.getAttribute('data-wide-split'), null, `${label} has no data-wide-split`);
    assert.equal(printRoot.querySelectorAll('.draws-sheet-print-section').length, 0, `${label} renders no split section wrappers`);
    assert.equal(printRoot.querySelectorAll('.draws-sheet-print-section-head').length, 0, `${label} renders no split section headings`);
    assert.equal(printRoot.querySelectorAll('table.draws-sheet-print-table').length, 1, `${label} renders one table`);
  }
});

test('wide held sheet with 12 Draw columns, long labels, and $1.23M+ amounts splits into balanced labeled sections with page-break invariants, repeated headers, and exact held figures', async (t) => {
  const { pineBook } = seedBooks(t);
  const wideBook = buildWideSyntheticBook(pineBook, {
    drawCount: 12,
    lineCount: 12,
    largeAmounts: true,
    longLabels: true,
    held: true,
  });
  const plan = planForBook(wideBook, 'wide-draw-12');

  assert.equal(plan.split, true, '12-Draw $1.23M+ sheet splits');
  assert.ok(plan.sections.length >= 2, 'splits into multiple sections');
  for (const section of plan.sections) {
    assert.ok(
      section.estimatedNumericWidthPx <= PRINT_MAX_NUMERIC_WIDTH_PX,
      `section ${section.index + 1} numeric width (${section.estimatedNumericWidthPx}px) fits within budget (${PRINT_MAX_NUMERIC_WIDTH_PX}px)`,
    );
    assert.ok(
      section.estimatedItemWidthPx >= PRINT_MIN_ITEM_WIDTH_PX,
      `section ${section.index + 1} Estimate line width (${section.estimatedItemWidthPx}px) >= ${PRINT_MIN_ITEM_WIDTH_PX}px`,
    );
  }

  for (const narrow of [false, true]) {
    narrowViewport = narrow;
    t.after(() => { narrowViewport = false; });
    const host = await mount(t, createElement(DrawsScreen, { initialBook: wideBook, initialDrawId: 'wide-draw-12' }));
    const printRoot = host.querySelector('.draws-sheet-print')!;
    assert.equal(printRoot.getAttribute('data-wide-split'), 'true', `wide sheet marks data-wide-split (narrow=${narrow})`);

    const sections = [...printRoot.querySelectorAll('section.draws-sheet-print-section')];
    assert.equal(sections.length, plan.sections.length, `rendered section count matches plan (narrow=${narrow})`);

    // Page-break invariant: sections are contiguous siblings so CSS `.draws-sheet-print-section + .draws-sheet-print-section`
    // breaks before every continuation section (2..N) without inserting a blank page before section 1.
    for (let i = 0; i < sections.length; i += 1) {
      const sec = sections[i]!;
      assert.equal(sec.getAttribute('data-sheet-print-section'), String(i + 1));
      assert.equal(sec.getAttribute('data-sheet-print-sections'), String(sections.length));
      if (i > 0) {
        assert.equal(sec.previousElementSibling, sections[i - 1], `section ${i + 1} directly follows section ${i} for CSS sibling page break`);
      }
      const head = sec.querySelector('.draws-sheet-print-section-head')!;
      assert.ok(head, `section ${i + 1} has section head`);
      assert.match(head.textContent ?? '', new RegExp(`Columns ${i + 1} of ${sections.length}`));
      if (i === 0) {
        assert.equal(head.getAttribute('data-sheet-print-section-head'), 'first');
      } else {
        assert.equal(head.getAttribute('data-sheet-print-section-head'), 'continuation');
        const headText = head.textContent ?? '';
        assert.match(headText, /Draws · Draw 12, draft/);
        assert.match(headText, /Synthetic Pine Customer · 200 Synthetic Pine Ln/);
        assert.match(headText, /Draft preview/);
        assert.match(headText, /Billing held/);
      }
    }

    // Column completeness & non-duplication invariant across all sections.
    let approvedCount = 0;
    let trailingCount = 0;
    const seenDraws: string[] = [];
    for (let i = 0; i < sections.length; i += 1) {
      const sec = sections[i]!;
      const table = sec.querySelector('table.draws-sheet-print-table')!;
      assert.equal(table.getAttribute('data-many-draws'), 'true');
      const headers = [...table.querySelectorAll('thead th')].map((th) => (th.textContent ?? '').trim().replace(/\s+/g, ' '));
      assert.equal(headers[0], 'Estimate line', `section ${i + 1} repeats Estimate line column`);
      if (headers.includes('Approved')) {
        assert.equal(i, 0, 'Approved appears only in section 1');
        approvedCount += 1;
      }
      if (headers.includes('Difference')) {
        assert.equal(i, sections.length - 1, 'trailing summary columns appear only in final section');
        assert.ok(headers.includes('%') && headers.includes('Left') && headers.includes('Final'));
        trailingCount += 1;
      }
      for (const h of headers) {
        const match = /^Draw \d+/.exec(h);
        if (match) seenDraws.push(match[0]);
      }

      // Every section repeats all 12 lines + 1 contingency + 4 bands + 3 totals = 20 rows in exact order.
      assert.equal(table.querySelectorAll('tbody tr[data-sheet-print-row="line"]').length, 12);
      assert.equal(table.querySelectorAll('tbody tr[data-sheet-print-row="contingency"]').length, 1);
      assert.equal(table.querySelectorAll('tbody tr[data-sheet-print-row="total"]').length, 3);
      const line1 = cellTexts(table.querySelector('tbody tr[data-line-id="wide-line-1"]')!);
      assert.match(line1[0]!, /Synthetic Estimate Line 1 — Engineered structural framing/);
      assert.match(line1[0]!, /Synthetic long working note confirming site inspection/);
      assert.match(line1[0]!, /Closed/);
    }
    assert.equal(approvedCount, 1, 'Approved rendered exactly once');
    assert.equal(trailingCount, 1, 'trailing summary columns rendered exactly once');
    assert.deepEqual(
      seenDraws,
      Array.from({ length: 12 }, (_, idx) => `Draw ${idx + 1}`),
      'all 12 Draw columns appear in exact order with no missing or duplicated columns',
    );
    assert.equal(printRoot.querySelectorAll('thead th.is-selected-draw').length, 1, 'selected Draw header highlighted once');
    assert.equal(printRoot.querySelector('thead th.is-selected-draw > span')?.textContent, 'Draw 12');

    // Source-value & held-suppression invariant across sections.
    const firstSectionLine1 = cellTexts(sections[0]!.querySelector('tbody tr[data-line-id="wide-line-1"]')!);
    assert.equal(firstSectionLine1[1], '$1,244,567.89', 'Line 1 Approved $1.24M value survives exact to the cent');
    assert.equal(firstSectionLine1[2], '$1,234,567.89', 'Line 1 Draw 1 $1.23M value survives exact to the cent');
    for (const key of ['total', 'change-orders-total', 'whole-job'] as const) {
      const firstTotal = cellTexts(sections[0]!.querySelector(`tbody tr[data-total-key="${key}"]`)!);
      assert.equal(firstTotal[1], '—', `held ${key} Approved stays suppressed in section 1`);
      const lastTotal = cellTexts(sections.at(-1)!.querySelector(`tbody tr[data-total-key="${key}"]`)!);
      assert.equal(lastTotal.at(-3), '—', `held ${key} Left stays suppressed in final section`);
      assert.equal(lastTotal.at(-2), '—', `held ${key} Final stays suppressed in final section`);
      assert.equal(lastTotal.at(-1), '—', `held ${key} Difference stays suppressed in final section`);
    }
    const draw12TotalCell = sections.at(-1)!.querySelector('tbody tr[data-total-key="whole-job"] td.is-selected-draw')?.textContent?.trim();
    const summaryText = printRoot.querySelector('.draws-sheet-print-summary')?.textContent ?? '';
    assert.ok(draw12TotalCell && draw12TotalCell.startsWith('$'), 'Draw 12 whole-job total prints numeric amount');
    assert.ok(summaryText.includes(draw12TotalCell), 'footer Customer charge matches Draw 12 whole-job total');
  }
});

test('layout planner prevents early collapse on 9 Draws with $1.23M and scales cleanly to 16+ Draws, unnumbered drafts, Cost-Plus, and extreme currencies', async (t) => {
  const { pineBook, cedarBook } = seedBooks(t);

  // 1. Verified early-collapse case from Neo report: 9 Draw columns with $1.23M row.
  const nineLarge = buildWideSyntheticBook(pineBook, { drawCount: 9, lineCount: 12, largeAmounts: true, held: true });
  const ninePlan = planForBook(nineLarge, 'wide-draw-9');
  assert.equal(ninePlan.split, true, '9 Draws with $1.23M splits to prevent collapse');
  assert.equal(ninePlan.sections.length, 2, '9 Draws with $1.23M balances cleanly across 2 sections');
  for (const section of ninePlan.sections) {
    assert.ok(section.estimatedItemWidthPx >= PRINT_MIN_ITEM_WIDTH_PX, `9-Draw section ${section.index + 1} keeps readable Estimate line width`);
  }

  // 2. Arbitrary high Draw counts (16 issued/draft + 1 unnumbered draft = 17 Draw columns, and 24 Draw columns).
  for (const [drawCount, extra] of [[16, 1], [24, 0]] as const) {
    const manyDrawsBook = buildWideSyntheticBook(cedarBook, {
      drawCount,
      extraUnnumberedDrafts: extra,
      lineCount: 10,
      largeAmounts: true,
      longLabels: true,
      held: false,
    });
    const plan = planForBook(manyDrawsBook, `wide-draw-${drawCount}`);
    assert.equal(plan.split, true, `${drawCount + extra} Draw columns split`);
    assert.equal(plan.sections[0]!.includeApproved, true);
    assert.equal(plan.sections.at(-1)!.includeTrailing, true);
    const allDrawIds = plan.sections.flatMap((section) => section.draws.map((col) => col.draw.drawId));
    assert.equal(allDrawIds.length, drawCount + extra, 'every Draw column assigned exactly once');
    assert.equal(new Set(allDrawIds).size, drawCount + extra, 'no duplicate Draw columns');
    for (const section of plan.sections) {
      assert.ok(section.estimatedNumericWidthPx <= PRINT_MAX_NUMERIC_WIDTH_PX);
      assert.ok(section.estimatedItemWidthPx >= PRINT_MIN_ITEM_WIDTH_PX);
    }
    if (extra === 1) {
      assert.match(plan.sections.at(-1)!.label, /Draft/, 'unnumbered trailing draft is named in section label');
    }
  }

  // 3. Cost-Plus wide sheet (14 Draw columns) omits % column and uses Cost-Plus section label.
  const costPlusWide = buildWideSyntheticBook(cedarBook, {
    drawCount: 14,
    lineCount: 8,
    largeAmounts: true,
    longLabels: true,
    held: false,
    costPlus: true,
  });
  const cpPlan = planForBook(costPlusWide, 'wide-draw-14');
  assert.equal(cpPlan.split, true);
  assert.match(cpPlan.sections.at(-1)!.label, /Left, Final, Difference$/);
  assert.equal(cpPlan.sections.at(-1)!.label.includes('%'), false);
  const cpHost = await mount(t, createElement(DrawsScreen, { initialBook: costPlusWide, initialDrawId: 'wide-draw-14' }));
  const cpPrint = cpHost.querySelector('.draws-sheet-print')!;
  assert.equal([...cpPrint.querySelectorAll('thead th')].some((th) => th.textContent?.trim() === '%'), false, 'Cost-Plus wide print omits % column');
  assert.match(cpPrint.querySelector('[data-sheet-print-section-head="continuation"]')?.textContent ?? '', /Cost-Plus/);

  // 4. Extreme wide currency ($123M+) even on a 4-Draw sheet splits cleanly instead of collapsing Estimate line.
  const hugeFourDraw = buildWideSyntheticBook(cedarBook, {
    drawCount: 4,
    lineCount: 6,
    largeAmounts: true,
    held: false,
    perLineBaseCents: 12_345_678_900, // $123,456,789.00
  });
  const hugePlan = planForBook(hugeFourDraw, 'wide-draw-4');
  assert.equal(hugePlan.split, true, '4 Draws with $123M+ values splits to keep Estimate line readable');
  for (const section of hugePlan.sections) {
    assert.ok(section.estimatedItemWidthPx >= PRINT_MIN_ITEM_WIDTH_PX);
  }

  // 5. Filtered wide sheet repeats filter summary on continuation section headers.
  const filteredWide = buildWideSyntheticBook(pineBook, { drawCount: 12, lineCount: 12, largeAmounts: true, longLabels: true, held: true });
  const filterHost = await mount(t, createElement(DrawsScreen, { initialBook: filteredWide, initialDrawId: 'wide-draw-12' }));
  const showSelect = filterHost.querySelector('.sheet-choice select') as unknown as { value: string; dispatchEvent(event: unknown): void } | null;
  assert.ok(showSelect);
  await act(async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value');
    descriptor?.set?.call(showSelect, 'Closed');
    showSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  const continuationHead = filterHost.querySelector('[data-sheet-print-section-head="continuation"]');
  assert.ok(continuationHead, 'filtered wide sheet still splits across sections');
  assert.match(continuationHead.textContent ?? '', /1 of 13 lines · Closed/, 'continuation header repeats active filter/Show context');

  // 6. Draw range formatter covers contiguous runs, single Draws, gaps, and trailing Drafts.
  const stub = (drawNumber: number | undefined, title: string) => ({
    draw: pineBook.draws[0]!,
    drawNumber,
    title,
    subtitle: 'Issued',
    widthPx: 60,
  });
  assert.equal(formatPrintDrawRange([stub(1, 'Draw 1')]), 'Draw 1');
  assert.equal(formatPrintDrawRange([stub(1, 'Draw 1'), stub(2, 'Draw 2'), stub(3, 'Draw 3')]), 'Draw 1–3');
  assert.equal(formatPrintDrawRange([stub(8, 'Draw 8'), stub(9, 'Draw 9'), stub(undefined, 'Draft')]), 'Draw 8–9, Draft');
  assert.equal(formatPrintDrawRange([stub(1, 'Draw 1'), stub(3, 'Draw 3')]), 'Draw 1, Draw 3');
});
