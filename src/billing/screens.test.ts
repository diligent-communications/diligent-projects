/**
 * Component tests for the Billing screens. The components are TSX, so they are loaded through Vite's server-side
 * module loader (the same transform the app build uses) and rendered to HTML with React's server renderer.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';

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

test('a draft preview shows "Assigned when issued" and withholds the total until a tax rate is chosen', async () => {
  const { InvoiceFace, draftPreviewFace } = await load<FaceModule>('/src/billing/InvoiceFace.tsx');
  const view = {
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
  const customer = { customerId: 'cus-a', revision: 1, name: 'Synthetic Customer A', billingAddress: '', phone: '', email: '' };
  const html = renderToStaticMarkup(createElement(InvoiceFace, { face: draftPreviewFace(view, seller, customer) }));
  const body = text(html);
  assert.match(html, /class="invoice-face is-preview"/);
  assert.match(body, /Number Assigned when issued/);
  assert.match(body, /Subtotal \$500\.00 Tax Choose tax rate This invoice —/);
  assert.doesNotMatch(body, /\$0\.00/, 'a missing tax rate never shows as zero');
  assert.match(body, /Job SYN-JOB-1/);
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
});

type DisplayModule = typeof import('./display.ts');
type InvoiceScreenModule = typeof import('./InvoiceScreen.tsx');
type DrawsScreenModule = typeof import('../draws/DrawsScreen.tsx');
type TitleModule = typeof import('../ui/document-title.ts');

test('the register names a Draw invoice by its Draw and job', async () => {
  const { forText } = await load<DisplayModule>('/src/billing/display.ts');
  assert.equal(forText({ kind: 'draw', jobId: 'SYN-JOB-1', drawNumber: 2 }), 'Draw 2 · SYN-JOB-1');
  assert.equal(forText({ kind: 'standalone', jobId: 'SYN-JOB-1', drawNumber: null }), 'SYN-JOB-1');
  assert.equal(forText({ kind: 'standalone', jobId: null, drawNumber: null }), '');
});

test('a Draw is named by its number and invoice, and a reopened draft by the Draw it was', async () => {
  const { drawName } = await load<DrawsScreenModule>('/src/draws/DrawsScreen.tsx');
  const issue = { drawNumber: 2, invoiceId: 'inv-2' } as never;
  const issued = { drawId: 'd2', status: 'issued', issue } as never;
  assert.equal(drawName(issued, { d2: { invoiceId: 'inv-2', number: 'SYN-0107', status: 'issued', replacedByNumber: null } }), 'Draw 2 · SYN-0107');
  assert.equal(drawName(issued), 'Draw 2', 'no invoice facts read yet');
  assert.equal(drawName({ drawId: 'd2', status: 'draft', issue: null, priorIssues: [{ invoiceId: 'inv-2', drawNumber: 2, issueDate: '2026-11-30', requestId: 'r' }] } as never), 'Draft, reopened Draw 2');
  assert.equal(drawName({ drawId: 'draft-3', status: 'draft', issue: null } as never), 'Draft draft-3');
});

test('a draft with unsaved text, a failed edit or a typed new line says what to finish before issue', async () => {
  const { unsavedDraftText } = await load<InvoiceScreenModule>('/src/billing/InvoiceScreen.tsx');
  assert.equal(unsavedDraftText([], false), null);
  assert.equal(unsavedDraftText(['Tax rate', 'the new line'], false), 'Finish Tax rate, the new line first. Leave a field to save it; add or clear a typed new line.');
  assert.match(unsavedDraftText(['a line amount', 'a line amount'], false) ?? '', /^Finish a line amount first/);
  assert.match(unsavedDraftText([], true) ?? '', /^Fix the edit that was not saved first/);
});

test('the tab title follows the most specific thing on screen', async () => {
  const { titleFor, defaultTitle } = await load<TitleModule>('/src/ui/document-title.ts');
  assert.equal(titleFor([]), defaultTitle);
  assert.equal(titleFor([{ title: 'Draws SYN-JOB-1', level: 0, order: 3 }, { title: 'Draws · Job', level: 1, order: 1 }, { title: 'SYN-0102', level: 2, order: 2 }]), 'SYN-0102');
  assert.equal(titleFor([{ title: 'Billing', level: 0, order: 2 }, { title: 'Invoices', level: 1, order: 1 }]), 'Invoices');
});
