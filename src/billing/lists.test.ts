/**
 * Billing lists and settings: the Customers rows on the grid, where a refused customer edit shows, how a failed read
 * is worded, and the next invoice number's preview. Loaded through Vite's server-side module loader, as the other
 * Billing screen tests are.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';

const root = fileURLToPath(new URL('../..', import.meta.url));
let vite: ViteDevServer;

before(async () => {
  vite = await createServer({ root, configFile: false, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] } });
});

after(async () => {
  await vite?.close();
});

type CustomersModule = typeof import('./CustomersScreen.tsx');
type ReadGateModule = typeof import('./ReadGate.tsx');
type SettingsModule = typeof import('./SettingsScreen.tsx');

const load = <T,>(path: string) => vite.ssrLoadModule(path) as Promise<T>;

const customer = { customerId: 'cus-1', revision: 2, name: 'Sample Customer', phone: '555-0100', email: 'sample@example.test', billingAddress: '1 Example Way\nSampletown, ST 00000' };

test('Customers on the grid: Name, Phone and Billing address, the email on a phone\'s second line, the phone on its right', async () => {
  const { customerColumns, customerNarrow, customerRows } = await load<CustomersModule>('/src/billing/CustomersScreen.tsx');
  assert.deepEqual(customerColumns.map((column) => column.title), ['Name', 'Phone', 'Billing address']);
  assert.ok(customerColumns.reduce((sum, column) => sum + column.width, 0) <= 751, 'the three columns fit beside the helper pane at a 1280 px window');
  assert.deepEqual(customerNarrow, { main: 'name', side: 'phone', sideWidth: 120 });

  const opened: string[] = [];
  const [row] = customerRows([customer], (id) => opened.push(id));
  assert.equal(row!.key, 'cus-1');
  assert.deepEqual(row!.values, { name: 'Sample Customer', phone: '555-0100', address: '1 Example Way, Sampletown, ST 00000' });
  const name = renderToStaticMarkup(createElement(Fragment, null, row!.cells.name));
  assert.match(name, /<button type="button" class="row-title row-open">Sample Customer<\/button>/, 'the name opens the customer in the pane');
  assert.match(name, /<span class="row-narrow">sample@example\.test<\/span>/, 'the email is the phone\'s second line');
  assert.match(renderToStaticMarkup(createElement(Fragment, null, row!.cells.phone)), /cell-side/);
  assert.match(renderToStaticMarkup(createElement(Fragment, null, row!.cells.address)), />1 Example Way, Sampletown, ST 00000</);
  assert.doesNotMatch(renderToStaticMarkup(createElement(Fragment, null, customerRows([{ ...customer, email: '' }], () => undefined)[0]!.cells.name)), /row-narrow/, 'no email, no second line');
});

test('a refused customer edit shows next to the field it names; anything else under the buttons', async () => {
  const { customerProblem } = await load<CustomersModule>('/src/billing/CustomersScreen.tsx');
  const refused = (field: string, reason: string) => ({ ok: false as const, kind: 'refused' as const, code: 'invalid_input', message: `${field}: ${reason}`, details: { field, reason } });
  assert.deepEqual(customerProblem(refused('changes.phone', 'must be at most 50 characters')), { field: 'phone', message: 'Must be at most 50 characters.', stale: false });
  assert.deepEqual(customerProblem(refused('name', 'must not be blank')), { field: 'name', message: 'Must not be blank.', stale: false });
  assert.equal(customerProblem(refused('customerId', 'is not a Billing ID')).field, 'form');
  assert.deepEqual(customerProblem({ ok: false, kind: 'stale', code: 'stale_base_revision', message: 'stale', details: {} }), { field: 'form', message: 'This customer was changed elsewhere. Nothing was saved.', stale: true });
  assert.equal(customerProblem({ ok: false, kind: 'unconfirmed', code: 'server_unreachable', message: 'The local API did not answer. Nothing was confirmed as saved.', details: {} }).field, 'form');
});

test('a failed read where the local API did not answer says what could not be read, in the page with Retry', async () => {
  const { ReadGate, failedReadText } = await load<ReadGateModule>('/src/billing/ReadGate.tsx');
  assert.equal(failedReadText({ code: 'server_unreachable', message: 'The local API did not answer. Nothing was confirmed as saved.' }, 'the customers'), 'The local API did not answer, so the customers could not be read.');
  assert.equal(failedReadText({ code: 'invoice_not_issued', message: 'This invoice is not issued.' }, 'the invoice face'), 'This invoice is not issued.', 'another failure keeps its own message');
  const html = renderToStaticMarkup(createElement(ReadGate<{ rows: string[] }>, {
    state: { status: 'failed', code: 'server_unreachable', message: 'The local API did not answer. Nothing was confirmed as saved.' },
    onRetry: () => undefined,
    what: 'the invoices',
    loading: 'Loading invoices…',
    children: () => null,
  }));
  assert.match(html, /class="sheet-alert billing-read-failed" role="alert" data-read-state="failed"/);
  assert.match(html, /The local API did not answer, so the invoices could not be read\./);
  assert.doesNotMatch(html, /Nothing was confirmed as saved/, 'a read never says a write\'s words');
  assert.match(html, /<button type="button" class="button">Retry<\/button>/);
});

test('Settings shows a Contract heading with wording, signer name and signer title', async () => {
  const { SettingsForm } = await load<SettingsModule>('/src/billing/SettingsScreen.tsx');
  const { defaultContract } = await load<typeof import('./contract-wording.ts')>('/src/billing/contract-wording.ts');
  const { defaultWaivers } = await load<typeof import('./waiver.ts')>('/src/billing/waiver.ts');
  const html = renderToStaticMarkup(createElement(SettingsForm, {
    settings: {
      revision: 1,
      prefix: 'INV-',
      nextNumber: 1,
      nextNumberText: 'INV-0001',
      business: { name: '', address: '', phone: '', email: '' },
      waivers: { ...defaultWaivers, signerName: 'Waiver Signer' },
      contract: { ...defaultContract, text: 'Synthetic terms for {contractAmount}.', signerName: 'Sample Signer', signerTitle: 'Sample Role' },
    },
    send: async () => ({ ok: false as const, kind: 'refused' as const, code: 'x', message: 'x', details: {} }),
    justSaved: false,
    onSaved: () => undefined,
    onReload: () => undefined,
  }));
  assert.match(html, /<h2 class="section-head">Contract<\/h2>/);
  assert.match(html, /for="setting-contract-wording">Contract wording<\/label>/);
  assert.match(html, /<textarea id="setting-contract-wording"[^>]*>Synthetic terms for \{contractAmount\}.<\/textarea>/);
  assert.match(html, /id="setting-contract-signer-name"[^>]*value="Sample Signer"/);
  assert.match(html, /for="setting-contract-signer-name">Signer name<\/label>/);
  assert.match(html, /id="setting-contract-signer-title"[^>]*value="Sample Role"/);
  assert.match(html, /for="setting-contract-signer-title">Signer title<\/label>/);
  assert.match(html, /id="setting-signer-name"[^>]*value="Waiver Signer"/, 'the waiver signer row stays');
});

test('the next invoice previews as it will print, and shows a dash while the prefix or number would be refused', async () => {
  const { nextInvoiceText } = await load<SettingsModule>('/src/billing/SettingsScreen.tsx');
  assert.equal(nextInvoiceText('SYN-', '105', false), 'SYN-0105');
  assert.equal(nextInvoiceText('SYN-', ' 12345 ', false), 'SYN-12345');
  assert.equal(nextInvoiceText('SYN-', '105', true), '—', 'a refused value never previews a number that will not be used');
  assert.equal(nextInvoiceText('SYN-', '0', false), '—');
  assert.equal(nextInvoiceText('SYN-', 'abc', false), '—');
  assert.equal(nextInvoiceText('bad prefix!', '105', false), '—');
});
