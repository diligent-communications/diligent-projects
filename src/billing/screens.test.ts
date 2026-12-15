/**
 * Component tests for the Billing screens. The components are TSX, so they are loaded through Vite's server-side
 * module loader (the same transform the app build uses) and rendered to HTML with React's server renderer.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { blockBillingStage } from '../../checks/billing-stage-fault.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation } from '../../server/operations.ts';
import { resolveDrawId } from '../draws/client.ts';
import { applyDrawCommand } from '../draws/commands.ts';
import { issueBlockers } from '../draws/engine.ts';
import { syntheticDrawBook, syntheticMixedTaxBook } from '../draws/fixtures.ts';
import { createDrawsDraftStorage } from '../draws/draft-storage.ts';
import { readDrawsStanding } from '../draws/http-transport.ts';
import { adoptNewerServer, enqueue, shownBook } from '../draws/offline-draft.ts';
import { reprintPacket, verifyPacket } from '../draws/packet.ts';
import { buildDrawFace, verifyFace } from './engine.ts';
import type { InvoiceFace as FrozenFace } from './model.ts';
import issuedBeforeRowLines from './issued-before-row-lines.fixture.json' with { type: 'json' };
import { buildDrawWaiver, defaultWaivers } from './waiver.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
let vite: ViteDevServer;

before(async () => {
  vite = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
});

after(async () => {
  await vite?.close();
});

async function load<T>(path: string): Promise<T> {
  return (await vite.ssrLoadModule(path)) as T;
}

type ReadGateModule = typeof import('./ReadGate.tsx');
type FaceModule = typeof import('./InvoiceFace.tsx');
type FixtureModule = typeof import('./face-fixture.ts');

function text(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

test('the original tax-inclusive invoice fingerprint and printed grouped lines survive the row upgrade', async () => {
  const { InvoiceFace, printableFromFrozen } = await load<FaceModule>('/src/billing/InvoiceFace.tsx');
  const { digest } = issuedBeforeRowLines;
  const face = issuedBeforeRowLines.face as FrozenFace;
  assert.equal(verifyFace(face, digest), true);
  assert.equal(verifyPacket(face.packet!), true);
  assert.equal(face.packet?.invoiceLines, undefined);
  assert.deepEqual(buildDrawFace({ packet: face.packet!, number: face.number, seller: face.seller,
    billTo: face.billTo, replacesNumber: face.replacesNumber }), face);
  const html = renderToStaticMarkup(createElement(InvoiceFace, { face: printableFromFrozen(face), digest }));
  const printed = text(html.slice(0, html.indexOf('class="invoice-packet"')));
  assert.match(printed, /Fixed-price work, Draw 1 T \$600\.00 Fixed-price work, Draw 1 \$300\.00/);
  assert.match(printed, /Subtotal \$900\.00 Sales tax 8\.25% on \$600\.00 \$49\.50 This invoice \$949\.50/);
});

test('the invoice face includes all 40 billed rows in order before the total and packet', async () => {
  const { InvoiceFace, printableFromFrozen } = await load<FaceModule>('/src/billing/InvoiceFace.tsx');
  let book = syntheticDrawBook(825);
  book.lines = Array.from({ length: 40 }, (_, index) => ({ ...book.lines[0]!,
    lineId: `synthetic-${index + 1}`, label: `Synthetic work row ${index + 1}`, approvedCents: 10825 }));
  const drawId = 'long';
  const context = { actor: { kind: 'person' as const }, requestId: 'synthetic-long-issue', chargeId: 'synthetic-long-charge', now: '2026-12-02T12:00:00Z' };
  book = applyDrawCommand(book, { type: 'create_draft', drawId }, context);
  for (const { lineId } of book.lines) book = applyDrawCommand(book, { type: 'bill_remainder', drawId, lineId }, context);
  book = applyDrawCommand(book, { type: 'issue_draw', drawId }, context);
  const face = buildDrawFace({ packet: reprintPacket(book, drawId), number: 'SYN-0040',
    seller: { name: 'Synthetic Builder', address: '', phone: '', email: '' },
    billTo: { customerId: null, name: 'Synthetic Customer', billingAddress: '' }, replacesNumber: null });
  const html = renderToStaticMarkup(createElement(InvoiceFace, { face: printableFromFrozen(face) }));
  const printed = text(html.slice(0, html.indexOf('class="invoice-packet"')));
  assert.deepEqual([...printed.matchAll(/Synthetic work row (\d+) T \$100\.00/g)].map((match) => Number(match[1])),
    Array.from({ length: 40 }, (_, index) => index + 1));
  assert.match(printed, /Synthetic work row 40 T \$100\.00 Subtotal \$4,000\.00 Sales tax 8\.25% on \$4,000\.00 \$330\.00 This invoice \$4,330\.00/);
});

test('a Billing read shows loading, failed with Retry, or empty: three distinct states', async () => {
  const { ReadGate } = await load<ReadGateModule>('/src/billing/ReadGate.tsx');
  const render = (state: Parameters<typeof ReadGate<{ rows: string[] }>>[0]['state']) =>
    renderToStaticMarkup(
      createElement(ReadGate<{ rows: string[] }>, {
        state,
        onRetry: () => undefined,
        loading: 'Loading invoices…',
        isEmpty: (value) => value.rows.length === 0,
        empty: createElement('p', null, 'No invoices yet.'),
        children: (value) => createElement('ul', null, value.rows.map((row) => createElement('li', { key: row }, row))),
      }),
    );

  const loading = render({ status: 'loading' });
  assert.match(loading, /data-read-state="loading"/);
  assert.match(text(loading), /Loading invoices…/);
  assert.doesNotMatch(loading, /No invoices yet|Retry/);

  const failed = render({ status: 'failed', message: 'The local API did not answer. Nothing was confirmed as saved.' });
  assert.match(failed, /data-read-state="failed"/);
  assert.match(failed, /role="alert"/);
  assert.match(text(failed), /did not answer/);
  assert.match(failed, /<button[^>]*>Retry<\/button>/);
  assert.doesNotMatch(failed, /No invoices yet/, 'a failed load never shows the empty message');

  const empty = render({ status: 'ready', value: { rows: [] } });
  assert.match(empty, /data-read-state="empty"/);
  assert.match(text(empty), /No invoices yet\./);
  assert.doesNotMatch(empty, /Retry/);

  const ready = render({ status: 'ready', value: { rows: ['SYN-0101'] } });
  assert.match(ready, /<li>SYN-0101<\/li>/);
  assert.doesNotMatch(ready, /data-read-state/);
});

const seller = { name: 'Synthetic Builders LLC', address: '1 Example Way\nSampletown, ST 00000', phone: '555-0100', email: 'office@example.test' };

function standaloneFace() {
  return {
    schema: 'invoice-face/v1' as const,
    number: 'SYN-0101',
    kind: 'standalone' as const,
    issueDate: '2026-11-30',
    seller,
    billTo: { customerId: 'cus-a', name: 'Synthetic Customer A', billingAddress: '200 Placeholder Road' },
    job: null,
    lines: [
      { lineId: 'ln-1', description: 'Synthetic service call', amountCents: 50_000 },
      { lineId: 'ln-2', description: 'Synthetic materials', amountCents: 75_000 },
    ],
    memo: 'Thank you.',
    subtotalCents: 125_000,
    taxRateBps: 825,
    taxCents: 10_313,
    totalCents: 135_313,
    replacesNumber: null,
  };
}

test('the issued face prints seller, INVOICE with number and date, Bill To, lines and "This invoice"; no balance', async () => {
  const { InvoiceFace, printableFromFrozen } = await load<FaceModule>('/src/billing/InvoiceFace.tsx');
  const html = renderToStaticMarkup(createElement(InvoiceFace, { face: printableFromFrozen(standaloneFace()), digest: 'a'.repeat(64) }));
  const body = text(html);
  assert.match(body, /Synthetic Builders LLC 1 Example Way Sampletown, ST 00000 555-0100 office@example\.test/);
  assert.match(body, /INVOICE Number SYN-0101 Date 2026-11-30/);
  assert.match(body, /Bill to Synthetic Customer A 200 Placeholder Road/);
  assert.match(body, /Synthetic service call \$500\.00 Synthetic materials \$750\.00/);
  assert.match(body, /Subtotal \$1,250\.00 Tax \(8\.25%\) \$103\.13 This invoice \$1,353\.13/);
  assert.match(body, /Fingerprint aaaaaaaaaaaa/);
  assert.doesNotMatch(body, /due|paid|balance/i, 'no amount due, paid or balance');
  assert.doesNotMatch(html, /data-void-mark/);
});

test('a void face carries VOID across it and is otherwise unchanged', async () => {
  const { InvoiceFace, printableFromFrozen } = await load<FaceModule>('/src/billing/InvoiceFace.tsx');
  const live = text(renderToStaticMarkup(createElement(InvoiceFace, { face: printableFromFrozen(standaloneFace()) })));
  const html = renderToStaticMarkup(createElement(InvoiceFace, { face: printableFromFrozen(standaloneFace()), voided: true }));
  assert.match(html, /class="invoice-face is-void"/);
  assert.match(html, /<div class="invoice-void-mark" data-void-mark="">VOID<\/div>/);
  assert.equal(text(html).replace(/^VOID /, ''), live, 'only the VOID mark is added');
  assert.match(text(html), /This invoice \$1,353\.13/);
});

const draftInvoiceView = {
  invoice: {
    invoiceId: 'inv-draft',
    kind: 'standalone' as const,
    revision: 3,
    status: 'draft' as const,
    draft: { customerId: 'cus-a', jobId: 'SYN-JOB-1', lines: [{ lineId: 'ln-1', description: 'Synthetic service call', amountCents: 50_000 }], taxRateBps: null, memo: '' },
    number: null,
    sequence: null,
    issue: null,
    void: null,
    replacesInvoiceId: null,
    replacedByInvoiceId: null,
  },
  numberText: 'Assigned when issued',
  totals: { subtotalCents: 50_000, taxRateBps: null, taxCents: null, totalCents: null },
  blockers: ['tax_rate_missing'],
  replacesNumber: null,
  replacedByNumber: null,
};

test('the real Draft invoice header keeps its title readable beside Issue and More at narrow widths', async (t) => {
  const { AppShell } = await load<typeof import('../shell/AppShell.tsx')>('/src/shell/AppShell.tsx');
  const { DraftEditor } = await load<InvoiceScreenModule>('/src/billing/InvoiceScreen.tsx');
  const shell = renderToStaticMarkup(createElement(AppShell, {
    route: { name: 'billing', view: { name: 'invoice', invoiceId: draftInvoiceView.invoice.invoiceId } },
    jobId: draftInvoiceView.invoice.draft.jobId, customer: null, stage: { hasEstimate: false, accepted: false }, jobCount: 0,
    title: null, children: null,
  }));
  const draft = renderToStaticMarkup(createElement(DraftEditor, {
    view: draftInvoiceView, jobIds: [], onView: () => undefined, onReload: () => undefined,
    send: async () => { throw new Error('unexpected invoice write'); },
  }));
  const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
  t.after(async () => window.close());
  const { document } = window;
  const style = document.createElement('style');
  style.textContent = readFileSync(new URL('../design/ui.css', import.meta.url), 'utf8');
  document.head.append(style);
  document.body.innerHTML = shell;
  const header = document.querySelector<InstanceType<typeof window.HTMLElement>>('.view-head[data-fit-header]')!;
  const markup = document.createElement('template');
  markup.innerHTML = draft;
  // The live ViewHead portals these same children into the AppShell header slot.
  header.querySelector('.view-head-slot')!.replaceWith(...markup.content.querySelector('.view-head')!.childNodes);
  const title = header.querySelector<InstanceType<typeof window.HTMLElement>>('h1')!;
  const meta = header.querySelector<InstanceType<typeof window.HTMLElement>>('.view-meta')!;
  const issue = header.querySelector<InstanceType<typeof window.HTMLElement>>('.view-actions > .button-main')!;
  const more = header.querySelector<InstanceType<typeof window.HTMLElement>>('.view-more')!;
  assert.equal(title.textContent, 'Draft invoice');
  assert.match(issue.textContent ?? '', /^Issue invoice/);
  assert.equal(more.getAttribute('aria-label'), 'More');
  assert.ok(header.querySelector('[aria-label="Draft"]'));

  for (const width of [360, 390]) {
    window.happyDOM.setViewport({ width, height: 844 });
    assert.equal(window.getComputedStyle(title).whiteSpace, 'normal', 'the title can wrap instead of ellipsizing');
    assert.equal(window.getComputedStyle(title).overflow, 'visible');
    assert.equal(window.getComputedStyle(meta).display, 'none', 'the duplicate Draft chip yields the title space');
    assert.notEqual(window.getComputedStyle(issue).display, 'none');
    assert.notEqual(window.getComputedStyle(more).display, 'none');
  }
});

test('a draft preview shows "Assigned when issued" and withholds the total until a tax rate is chosen', async () => {
  const { PaperPreview } = await load<typeof import('../documents/PaperPreview.tsx')>('/src/documents/PaperPreview.tsx');
  const { invoicePaper, invoiceTextMode } = await load<typeof import('../documents/invoice-paper.ts')>('/src/documents/invoice-paper.ts');
  const paper = invoicePaper({
    kind: draftInvoiceView.invoice.kind,
    number: null,
    issueDate: null,
    seller: { ...seller, website: 'builder.example.test' },
    billTo: { name: 'Synthetic Customer A', billingAddress: '' },
    job: { jobId: 'SYN-JOB-1', siteLabel: '' },
    lines: draftInvoiceView.invoice.draft.lines,
    memo: '',
    ...draftInvoiceView.totals,
    replacesNumber: null,
  });
  const html = renderToStaticMarkup(createElement(PaperPreview, { paper, logoUrl: null, textMode: invoiceTextMode(paper) }));
  const body = text(html);
  assert.match(html, /class="paper-preview"/);
  assert.match(body, /DRAFT INVOICE/);
  assert.match(body, /Invoice no\. Assigned when issued/);
  assert.match(body, /DRAFT - not issued\. This is not a request for payment\./);
  assert.match(body, /Subtotal \$500\.00 Sales tax Not stated: tax rate missing This invoice Withheld until the tax rate is entered/);
  assert.doesNotMatch(body, /\$0\.00/, 'a missing tax rate never shows as zero');
  assert.match(body, /PROJECT SYN-JOB-1/);
  assert.match(body, /builder\.example\.test/);
});

test('the Draw kind of the face has a job site block and the supporting packet (fixture face)', async () => {
  const { InvoiceFace, printableFromFrozen } = await load<FaceModule>('/src/billing/InvoiceFace.tsx');
  const { fixtureDrawFace } = await load<FixtureModule>('/src/billing/face-fixture.ts');
  const face = fixtureDrawFace();
  const html = renderToStaticMarkup(createElement(InvoiceFace, { face: printableFromFrozen(face) }));
  const body = text(html);
  assert.match(html, /data-kind="draw"/);
  assert.match(body, /Job site 100 Synthetic Street job-synthetic-1 Progress Draw 1/);
  assert.match(body, /Fixed-price work, Draw 1 \$10,800\.00 Contingency, Draw 1 \$1,250\.00/);
  assert.match(body, /Subtotal \$12,050\.00 Tax \(8\.25%\) \$994\.13 This invoice \$13,044\.13/);
  assert.match(body, /Progress Draw 1, supporting packet/);
  assert.match(html, /class="draw-packet"/);
  // One packet heading, not two, and nothing on the printed Draw invoice implies a payment balance.
  assert.equal(body.match(/supporting packet/g)?.length, 1, 'one supporting-packet heading');
  assert.doesNotMatch(body, /Draw 1 Contract summary/, 'the packet does not repeat its own "Draw 1" heading');
  assert.doesNotMatch(body, /due|paid|balance/i, 'no amount due, paid or balance on the Draw face either');
  assert.match(body, /Tax 8\.25% \$994\.13 This Draw \$13,044\.13 Packet fingerprint/, 'the last packet row reads This Draw');
  assert.equal(face.totalCents, face.subtotalCents + face.taxCents);
  assert.deepEqual(face.lines.map((line) => line.lineId), ['fixed-price', 'contingency']);
  assert.doesNotMatch(html, /invoice-tax-mark|invoice-tax-note|Sales tax/);
});

test('only the invoice splits mixed taxable rows and prints the tax legend', async () => {
  const { InvoiceFace, printableFromFrozen } = await load<FaceModule>('/src/billing/InvoiceFace.tsx');
  const ctx = {
    actor: { kind: 'person' as const }, now: '2026-12-02T19:00:00.000Z',
    requestId: 'mixed-tax-print', chargeId: 'mixed-tax-print-charge',
  };
  const drawId = 'mixed-tax';
  let book = applyDrawCommand(syntheticMixedTaxBook(), { type: 'create_draft', drawId }, ctx);
  for (const lineId of ['ln-foundation', 'ln-walls']) {
    book = applyDrawCommand(book, { type: 'apply_percent_complete', drawId, lineId, percentCompleteBps: 5000 }, ctx);
  }
  book = applyDrawCommand(book, { type: 'issue_draw', drawId }, ctx);
  const face = buildDrawFace({
    packet: reprintPacket(book, drawId), number: 'SYN-0102', seller,
    billTo: { customerId: null, name: 'Synthetic Customer', billingAddress: '' }, replacesNumber: null,
  });
  const html = renderToStaticMarkup(createElement(InvoiceFace, { face: printableFromFrozen(face) }));
  const [invoice, packet] = text(html).split('Progress Draw 1, supporting packet');
  assert.match(invoice!, /Materials T \$600\.00 Installation \$300\.00/);
  assert.match(invoice!, /Subtotal \$900\.00 Sales tax 8\.25% on \$600\.00 \$49\.50 This invoice \$949\.50/);
  assert.match(invoice!, /T = taxable line\. Line amounts are before tax\./);
  assert.doesNotMatch(invoice!, /due|paid|balance/i);
  assert.match(packet!, /\$1,299\.00 \$0\.00 \$649\.50 \$649\.50/);
  assert.doesNotMatch(packet!, /tax/i);
});

test('a frozen waiver follows the supporting packet and carries VOID on a void reprint', async () => {
  const { InvoiceFace, printableFromFrozen } = await load<FaceModule>('/src/billing/InvoiceFace.tsx');
  const { fixtureDrawFace } = await load<FixtureModule>('/src/billing/face-fixture.ts');
  const { buildDrawWaiver, defaultWaivers } = await load<typeof import('./waiver.ts')>('/src/billing/waiver.ts');
  const face = fixtureDrawFace();
  face.waiver = buildDrawWaiver(face, { ...defaultWaivers, progressText: 'Synthetic wording for {invoiceNumber}.' }, { signerName: 'Sample Signer', signerTitle: '' });
  const html = renderToStaticMarkup(createElement(InvoiceFace, { face: printableFromFrozen(face), voided: true }));
  assert.match(html, /class="invoice-packet".*class="invoice-waiver".*data-waiver-void-mark="">VOID/s);
  assert.match(text(html), /Amount \$13,044\.13 Through date .* Sample Signer Signature Date/);
});

test('a draft Draw with sample wording shows a marked waiver only while the waiver switch is on', async () => {
  const { fixtureDrawFace } = await load<FixtureModule>('/src/billing/face-fixture.ts');
  const face = { ...fixtureDrawFace(), number: 'Assigned when issued' };
  const settings = { ...defaultWaivers, progressText: 'Synthetic sample for {amount}.', progress: { sample: true } };
  const signer = { signerName: 'Sample Signer', signerTitle: 'Sample Role' };
  assert.equal(buildDrawWaiver(face, { ...settings, enabled: false }, signer), undefined);
  const preview = buildDrawWaiver(face, { ...settings, enabled: true }, signer);
  assert.equal(preview?.title, 'SAMPLE WORDING. NOT FOR USE.\nConditional Progress Waiver');
  assert.equal(preview?.body, 'Synthetic sample for $13,044.13.');
  assert.equal(preview?.signerName, signer.signerName);
  assert.equal(preview?.signerTitle, signer.signerTitle);
});

test('a Final Draw invoice prints the close-out columns and conditional final waiver', async () => {
  const { InvoiceFace, printableFromFrozen } = await load<FaceModule>('/src/billing/InvoiceFace.tsx');
  const { forText } = await load<DisplayModule>('/src/billing/display.ts');
  const fixture = syntheticDrawBook();
  const costPlus = fixture.lines[1]!;
  costPlus.pricing = 'cost_plus';
  costPlus.approvedCents = 1000;
  const drawId = 'final';
  const requests = [
    { type: 'add_change_order', changeOrder: { taxable: true, changeOrderId: 'co-test', description: 'Synthetic addition', amountCents: 1000 } },
    { type: 'approve_change_order', changeOrderId: 'co-test', approvedBy: 'Synthetic Customer', approvedOn: '2026-11-30' },
    { type: 'create_draft', drawId },
    { type: 'set_line_amount', drawId, lineId: 'ln-foundation', currentCents: 995_000 },
    { type: 'set_manual_cost', lineId: costPlus.lineId, manualCostCents: 1000 },
    { type: 'set_line_amount', drawId, lineId: costPlus.lineId, currentCents: 1100 },
    { type: 'mark_draw_final', drawId, final: true },
    { type: 'issue_draw', drawId, issueDate: '2026-11-30' },
  ] as const;
  const book = requests.reduce((current, command) => applyDrawCommand(current, command, {
    actor: { kind: 'person' }, now: '2026-11-30T12:00:00Z', chargeId: 'synthetic-charge', requestId: 'synthetic-issue',
  }), fixture);
  const face = buildDrawFace({
    number: 'SYN-0103', seller, billTo: { customerId: null, name: 'Synthetic Customer', billingAddress: '' },
    packet: book.draws[0]!.issue!.snapshot, replacesNumber: null,
  });
  face.waiver = buildDrawWaiver(face, { ...defaultWaivers, finalText: 'Synthetic final wording for {amount}.' }, defaultWaivers);
  const html = renderToStaticMarkup(createElement(InvoiceFace, { face: printableFromFrozen(face) }));
  const body = text(html);
  assert.match(body, /Job site 100 Synthetic Street job-synthetic-1 Final Draw 1/);
  assert.match(html, /<h2>Final Draw 1<\/h2>/);
  assert.match(html, /<h3>Fixed-price work<\/h3><table[^>]*aria-label="Fixed-price work"/);
  assert.match(html, /<h3>Change orders<\/h3><table[^>]*aria-label="Change orders"/);
  assert.match(body, /Item Approved Prior This Draw Total billed Variance/);
  assert.match(body, /Item Estimate Prior This Draw Total billed Variance/);
  assert.match(body, /Foundation \$10,000\.00 \$0\.00 \$9,950\.00 \$9,950\.00 −\$50\.00/);
  assert.match(body, /Wall framing \$10\.00 \$0\.00 \$11\.00 \$11\.00 \+\$1\.00/);
  assert.match(body, /Conditional Final Waiver Synthetic final wording for \$9,961\.00\./);
  assert.doesNotMatch(body, /remaining|left to bill|payments?|amount due|balance/i);
  assert.equal(forText({ kind: 'draw', jobId: book.jobId, drawNumber: 1, final: true }), `Final Draw 1 · ${book.jobId}`);
});

type DisplayModule = typeof import('./display.ts');
type InvoiceScreenModule = typeof import('./InvoiceScreen.tsx');
type DrawsScreenModule = typeof import('../draws/DrawsScreen.tsx');
type DrawsSheetModule = typeof import('../draws/draws-sheet.ts');
type TitleModule = typeof import('../ui/document-title.ts');

test('the register names a Draw invoice by its Draw and job', async () => {
  const { forText } = await load<DisplayModule>('/src/billing/display.ts');
  assert.equal(forText({ kind: 'draw', jobId: 'SYN-JOB-1', drawNumber: 2 }), 'Draw 2 · SYN-JOB-1');
  assert.equal(forText({ kind: 'standalone', jobId: 'SYN-JOB-1', drawNumber: null }), 'SYN-JOB-1');
  assert.equal(forText({ kind: 'standalone', jobId: null, drawNumber: null }), '');
});

test('the Draw heading carries the invoice number and the picker carries the Draw number and status', async () => {
  const { drawColumns, drawNumbers, drawPickerLabel } = await load<DrawsSheetModule>('/src/draws/draws-sheet.ts');
  const issued = { drawId: 'd1', status: 'issued', issue: { drawNumber: 1, invoiceId: 'inv-1' } } as never;
  const invoices = { d1: { invoiceId: 'inv-1', number: 'SYN-0107', status: 'issued' as const, replacedByNumber: null } };
  const heading = drawColumns([issued], issued, false, invoices).find(({ key }) => key === 'draw:d1');
  assert.deepEqual([heading?.title, heading?.subtitle], ['Draw 1', 'Issued · SYN-0107']);
  assert.equal(drawColumns([issued], issued, false).find(({ key }) => key === 'draw:d1')?.subtitle, 'Issued', 'no invoice facts read yet');
  const reopened = { drawId: 'd2', status: 'draft', issue: null, priorIssues: [{ invoiceId: 'inv-2', drawNumber: 2, issueDate: '2026-11-30', requestId: 'r' }] } as never;
  const draft = { drawId: 'draft-storage-id', status: 'draft', issue: null } as never;
  const numbers = drawNumbers([issued, reopened, draft]);
  assert.equal(drawPickerLabel(issued, numbers.get('d1')!, invoices.d1), 'Draw 1, issued');
  assert.equal(drawPickerLabel(reopened, numbers.get('d2')!), 'Draw 2, draft');
  assert.equal(drawPickerLabel(draft, numbers.get('draft-storage-id'), undefined, 2), 'Draft after Draw 2');
});

const invoiceRefreshCases = [
  { change: 'finished', unsent: false },
  { change: 'finished', unsent: true },
  { change: 'void', unsent: false },
  { change: 'void', unsent: true },
];
for (const { change, unsent } of invoiceRefreshCases) {
  test(`Draws refreshes a ${change} invoice at the same revision with ${unsent ? 'one unsent edit' : 'an empty queue'}`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'projects-invoice-refresh-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const jobs = createJobStore(directory);
    const jobId = 'synthetic-invoice-refresh';
    const actor = { kind: 'person' as const };
    const operation = (name: string, input: Record<string, unknown>) => runOperation(jobs, name, input, actor);
    function call<T = { revision: number }>(name: string, input: Record<string, unknown>): T {
      const answer = operation(name, input);
      if (!answer.ok) assert.fail(`${name}: ${answer.error.code} ${answer.error.message}`);
      return answer.result as T;
    }
    const storage = createDrawsDraftStorage(null);
    const read = async () => {
      const standing = await readDrawsStanding(jobId, async (url, init) =>
        Response.json(operation(String(url).split('/').at(-1)!, JSON.parse(String(init?.body)).input)), storage);
      assert.equal(standing.kind, 'accepted');
      assert.equal(standing.source, 'server');
      return standing.state;
    };
    const loadDevice = () => {
      const loaded = storage.load(jobId);
      assert.equal(loaded.status, 'loaded');
      return loaded.record;
    };
    const { DrawsScreen } = await load<DrawsScreenModule>('/src/draws/DrawsScreen.tsx');
    const render = (record: ReturnType<typeof loadDevice>) => renderToStaticMarkup(createElement(DrawsScreen, {
      book: shownBook(record), baseRevision: record.base.revision, invoices: record.base.invoices, initialDrawId: 'issued',
      onCommand: () => ({ ok: false as const, code: 'server_unreachable' }),
    }));

    call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' });
    const started = call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' });
    const priced = call('estimate.set_quantity', { jobId, baseRevision: started.revision, requestId: 'price', lineId: 'exterior-doors', quantity: 3 });
    const rated = call('estimate.set_tax_rate', { jobId, baseRevision: priced.revision, requestId: 'estimate-tax', taxRateBps: 0 });
    let { revision } = call('estimate.accept', { jobId, estimateRevision: rated.revision, requestId: 'accept' });
    ({ revision } = call('contract.record_signed', { jobId, baseRevision: revision, requestId: 'sign', signedBy: 'Synthetic Customer', signedOn: '2020-01-01' }));
    function write(name: string, requestId: string, fields: Record<string, unknown>) {
      ({ revision } = call(name, { jobId, baseRevision: revision, requestId, ...fields }));
    }
    write('draws.create_draft', 'create', { drawId: 'issued' });
    write('draws.create_draft', 'other-create', { drawId: 'other' });
    write('draws.set_line_amount', 'amount', { drawId: 'issued', lineId: 'materials', currentCents: 10_000 });

    const issue = { jobId, baseRevision: revision, requestId: 'issue', drawId: 'issued' };
    if (change === 'finished') {
      const unblockBillingSave = blockBillingStage();
      const failedInvoice = operation('draws.issue_draw', issue);
      unblockBillingSave();
      assert.equal(failedInvoice.ok, false);
      assert.equal(failedInvoice.error.code, 'draw_invoice_not_saved');
    }
    type IssueResult = { invoice: { invoiceId: string; number: string } };
    const issued = change === 'void' ? call<IssueResult>('draws.issue_draw', issue) : null;

    const savedRevision = (await read()).revision;
    let record = loadDevice();
    assert.equal(record.base.invoices.issued?.status, issued ? 'issued' : 'missing');
    if (!issued) assert.match(render(record), /data-invoice-unfinished/);
    if (unsent) {
      const edit = enqueue(record, { type: 'set_line_note', drawId: 'other', lineId: 'materials', note: 'Synthetic note' }, () => 'offline-note');
      assert.ok(edit.ok);
      record = edit.record;
      storage.save(record);
    }

    async function refresh() {
      const saved = await read();
      assert.equal(saved.revision, savedRevision, 'Billing did not advance the Draws revision');
      // The standing read writes to the device when clean. An open workspace also refreshes its pending record.
      const next = unsent ? adoptNewerServer(record, saved) : loadDevice();
      assert.deepEqual(next.queue, record.queue);
      if (unsent) {
        assert.equal(next.base.book, record.base.book);
        assert.equal(next.saveState, 'local');
        assert.equal(shownBook(next).draws.find((draw) => draw.drawId === 'other')?.entries.find((entry) => entry.lineId === 'materials')?.note, 'Synthetic note');
        storage.save(next);
      }
      record = next;
    }

    if (issued) {
      call('billing.void_invoice', { invoiceId: issued.invoice.invoiceId, baseRevision: 1, requestId: 'void', reason: 'Synthetic amount correction' });
      await refresh();
      assert.equal(record.base.invoices.issued?.status, 'void');
      assert.match(render(record), /data-invoice-void[^]*Reopen Draw…/);
    } else {
      const finished = call<IssueResult>('draws.issue_draw', issue);
      await refresh();
      assert.equal(record.base.invoices.issued?.status, 'issued');
      assert.equal(record.base.invoices.issued?.number, finished.invoice.number);
      assert.doesNotMatch(render(record), /data-invoice-unfinished|data-invoice-void/);
    }
  });
}

test('a draft with unsaved text, a failed edit or a typed new line says what to finish before issue', async () => {
  const { unsavedDraftText } = await load<InvoiceScreenModule>('/src/billing/InvoiceScreen.tsx');
  assert.equal(unsavedDraftText([], false), null);
  assert.equal(unsavedDraftText(['Tax rate', 'the new line'], false), 'Finish Tax rate, the new line first.');
  assert.match(unsavedDraftText(['a line amount', 'a line amount'], false) ?? '', /^Finish a line amount first/);
  assert.match(unsavedDraftText([], true) ?? '', /^Fix the edit that was not saved first/);
});

test('the tab title follows the most specific thing on screen', async () => {
  const { titleFor, defaultTitle } = await load<TitleModule>('/src/ui/document-title.ts');
  assert.equal(titleFor([]), defaultTitle);
  assert.equal(titleFor([{ title: 'Draws SYN-JOB-1', level: 0, order: 3 }, { title: 'Draws · Job', level: 1, order: 1 }, { title: 'SYN-0102', level: 2, order: 2 }]), 'SYN-0102');
  assert.equal(titleFor([{ title: 'Billing', level: 0, order: 2 }, { title: 'Invoices', level: 1, order: 1 }]), 'Invoices');
});

test('regression: Issue Draw confirmation and Bill to choice are bound to the Draw that opened them and close when it changes or is deleted', async () => {
  const source = readFileSync(new URL('../draws/DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /const \[confirmingIssue, setConfirmingIssue\]/, 'confirmation is not an unkeyed boolean');
  assert.doesNotMatch(source, /const \[billToId, setBillToId\]/, 'Bill to choice is not unkeyed state');

  const mod = await load<Record<string, unknown>>('/src/draws/DrawsScreen.tsx');
  assert.equal(typeof mod.openIssueConfirmState, 'function', 'openIssueConfirmState is exported');
  assert.equal(typeof mod.activeIssueConfirm, 'function', 'activeIssueConfirm is exported');
  assert.equal(typeof mod.issueConfirmWithBillToRead, 'function', 'issueConfirmWithBillToRead is exported');
  assert.equal(typeof mod.issueConfirmWithBillToId, 'function', 'issueConfirmWithBillToId is exported');
  assert.equal(typeof mod.issueCommandForConfirm, 'function', 'issueCommandForConfirm is exported');

  const openIssueConfirmState = mod.openIssueConfirmState as (drawId: string, openId: number, hasReadBillTo: boolean) => unknown;
  const activeIssueConfirm = mod.activeIssueConfirm as (confirm: unknown, selectedDrawId: string | null, issueReady: boolean, locked: boolean) => unknown;
  const issueConfirmWithBillToRead = mod.issueConfirmWithBillToRead as (confirm: unknown, drawId: string, openId: number, read: unknown) => unknown;
  const issueConfirmWithBillToId = mod.issueConfirmWithBillToId as (confirm: unknown, drawId: string, billToId: string) => unknown;
  const issueCommandForConfirm = mod.issueCommandForConfirm as (
    confirm: unknown,
    base: { type: 'issue_draw'; drawId: string; issueDate: string },
  ) => unknown;

  // Prepare two issuable drafts (d1 and d2).
  const meta = { actor: { kind: 'person' as const }, requestId: 'r', now: '2026-12-01T00:00:00.000Z', chargeId: 'chg-test' };
  let book = applyDrawCommand(syntheticDrawBook(825), { type: 'create_draft', drawId: 'd1' }, meta);
  book = applyDrawCommand(book, { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 100_000 }, meta);
  book = applyDrawCommand(book, { type: 'create_draft', drawId: 'd2' }, meta);
  book = applyDrawCommand(book, { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-walls', currentCents: 50_000 }, meta);
  assert.deepEqual(issueBlockers(book, 'd1'), []);
  assert.deepEqual(issueBlockers(book, 'd2'), []);

  // Open Issue Draw on d1 and pick a non-default Bill to customer.
  let confirm = openIssueConfirmState('d1', 1, true);
  confirm = issueConfirmWithBillToRead(confirm, 'd1', 1, {
    ok: true,
    value: {
      defaultCustomerId: 'cus-a',
      customers: [
        { customerId: 'cus-a', name: 'Synthetic Customer A' },
        { customerId: 'cus-b', name: 'Synthetic Customer B' },
      ],
    },
  });
  confirm = issueConfirmWithBillToId(confirm, 'd1', 'cus-b');
  assert.ok(activeIssueConfirm(confirm, 'd1', true, false));
  assert.deepEqual(issueCommandForConfirm(confirm, { type: 'issue_draw', drawId: 'd1', issueDate: '2026-12-01' }), {
    type: 'issue_draw',
    drawId: 'd1',
    issueDate: '2026-12-01',
    billToCustomerId: 'cus-b',
  });

  // Delete d1: selection falls back to d2 (also issuable). The confirmation must close and refuse to issue d2.
  const afterDelete = applyDrawCommand(book, { type: 'remove_draft', drawId: 'd1' }, meta);
  const fallback = resolveDrawId(afterDelete, 'd1');
  assert.equal(fallback, 'd2');
  assert.equal(activeIssueConfirm(confirm, fallback, true, false), null, 'confirmation closes when selection falls back to another issuable draft');
  assert.equal(issueCommandForConfirm(confirm, { type: 'issue_draw', drawId: fallback, issueDate: '2026-12-01' }), null, 'confirmation bound to d1 cannot issue d2');
  assert.equal(activeIssueConfirm(confirm, null, false, false), null, 'confirmation closes when the Draw goes away');

  // Opening a fresh confirmation on d2 starts with no leftover Bill to choice, and a late read for d1 cannot overwrite it.
  const d2Confirm = openIssueConfirmState('d2', 2, true);
  const afterLateD1Read = issueConfirmWithBillToRead(d2Confirm, 'd1', 1, {
    ok: true,
    value: { defaultCustomerId: 'cus-b', customers: [{ customerId: 'cus-b', name: 'Synthetic Customer B' }] },
  });
  assert.equal(afterLateD1Read, d2Confirm, 'late Bill to read for d1 is ignored');

  // DrawsScreen wires confirmation and Bill to through the Draw-bound helpers.
  assert.match(source, /activeIssueConfirm\(/);
  assert.match(source, /issueCommandForConfirm\(/);
});

test('regression: pressing Enter in the void Reason field does not submit the irreversible void', () => {
  const source = readFileSync(new URL('./InvoiceScreen.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('{voiding ? (');
  assert.ok(start >= 0, 'void confirmation block exists');
  const block = source.slice(start, source.indexOf(') : null}', start));
  assert.match(block, /aria-label="Confirm void"/);
  assert.doesNotMatch(block, /<form\b/, 'Confirm void is not a form, so Enter in Reason cannot trigger implicit submit');
  assert.doesNotMatch(block, /onSubmit\s*=/, 'Confirm void has no form submit handler');
  assert.doesNotMatch(block, /type="submit"/, 'Void invoice is not a submit button');
  assert.match(block, /<button[^>]*type="button"[^>]*onClick=\{\(\) => void voidInvoice\(\)\}[^>]*>Void invoice<\/button>/, 'Void invoice triggers only via its button click');
  assert.doesNotMatch(block, /onKey(?:Down|Up|Press)\s*=/, 'Reason input does not submit on keyboard Enter');
});

test('the draft editor keeps tax feedback in the totals and shows dollar amounts without changing edit text', () => {
  const source = readFileSync(new URL('./InvoiceScreen.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('<div className="draft-editor"');
  assert.ok(start > 0);
  assert.doesNotMatch(source.slice(0, start), /billingMessage\(blockers\[0\]|Choose a tax rate before issuing/);
  assert.match(source, /code !== 'tax_rate_missing'/);
  const draft = source.slice(start, source.indexOf('function LinesTable', start));
  assert.match(draft, /row.key === 'tax' && row.missing \? <dt>Tax rate needed<\/dt>/);
  assert.match(draft, /saved=\{taxRateInputText\(draft.taxRateBps\)\}/);
  assert.doesNotMatch(draft, /placeholder="8\.25"/);
  assert.match(source.slice(source.indexOf('function LinesTable')), /className="draft-amount-text"[^>]*>\{`\$\$\{text\}`\}/);
});

test('the draft shows the current non-tax blocker beside Issue and leaves missing tax in the totals', async () => {
  const { DraftEditor } = await load<InvoiceScreenModule>('/src/billing/InvoiceScreen.tsx');
  const render = (customerId: string | null, hasLines: boolean, blockers: string[]) =>
    renderToStaticMarkup(createElement(DraftEditor, {
      view: {
        ...draftInvoiceView, blockers,
        invoice: {
          ...draftInvoiceView.invoice,
          draft: { ...draftInvoiceView.invoice.draft, customerId, lines: hasLines ? draftInvoiceView.invoice.draft.lines : [] },
        },
      },
      send: async () => { throw new Error('unexpected invoice write'); },
      jobIds: [], onView: () => undefined, onReload: () => undefined,
    }));

  for (const [html, message] of [
    [render(null, false, ['customer_required', 'invoice_empty', 'tax_rate_missing']), 'Choose a customer before issuing the invoice.'],
    [render('cus-a', false, ['invoice_empty', 'tax_rate_missing']), 'Add at least one line before issuing the invoice.'],
  ] as const) {
    const actions = html.slice(html.indexOf('class="draft-actions'), html.indexOf('class="draft-editor"'));
    assert.ok(actions.includes(message), 'the guidance is visible text above the draft editor');
    const issue = /<button[^>]*\bdisabled=""[^>]*aria-describedby="([^"]+)"[^>]*>Issue invoice[^<]*<\/button>/.exec(html);
    assert.ok(issue, 'the disabled Issue button refers to the visible guidance');
    assert.ok(actions.includes(`id="${issue[1]}"`));
    assert.match(html, /data-total-row="tax"><dt>Tax rate needed<\/dt>/);
    assert.doesNotMatch(html, /Choose a tax rate before issuing/);
  }

  const taxOnly = render('cus-a', true, ['tax_rate_missing']);
  assert.doesNotMatch(taxOnly, /class="draft-actions"|Choose a tax rate before issuing/);
  assert.match(taxOnly, /data-total-row="tax"><dt>Tax rate needed<\/dt>/);
});
