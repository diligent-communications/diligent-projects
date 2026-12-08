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
import { settingsModel } from '../settings/sections.ts';
import { grownColumns } from '../grid/column-widths.ts';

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
  assert.ok(customerColumns.reduce((sum, column) => sum + column.width, 0) <= 1039, 'the three columns fit under the helper pane at a 1280 px window');
  for (const [room, address] of [[1681, 1121], [1201, 641]] as const) {
    assert.deepEqual(grownColumns(customerColumns, room, [], room, new Map([['name', 491]])).map(({ width }) => width), [420, 140, address]);
  }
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

test('Settings shows one signer in Documents and the website and logo in Business', async () => {
  const { SettingsForm } = await load<SettingsModule>('/src/billing/SettingsScreen.tsx');
  const { defaultContract } = await load<typeof import('./contract-wording.ts')>('/src/billing/contract-wording.ts');
  const { defaultWaivers } = await load<typeof import('./waiver.ts')>('/src/billing/waiver.ts');
  const section = settingsModel('documents').current;
  assert.equal(section.id, 'documents');
  const settings = {
      revision: 1,
      prefix: 'INV-',
      nextNumber: 1,
      nextNumberText: 'INV-0001',
      logo: null,
      business: { name: '', address: '', phone: '', email: '', website: 'builder.example.test', signerName: 'Sample Signer', signerTitle: 'Sample Role' },
      waivers: { ...defaultWaivers, signerName: 'Sample Signer', signerTitle: 'Sample Role' },
      contract: { ...defaultContract, text: 'Synthetic terms for {contractAmount}.', signerName: 'Sample Signer', signerTitle: 'Sample Role' },
  };
  const send = async () => ({ ok: false as const, kind: 'refused' as const, code: 'x', message: 'x', details: {} });
  const html = renderToStaticMarkup(createElement(SettingsForm, { section, settings, send }));
  assert.match(html, /aria-label="Business signer"><h3>Business signer<\/h3><div class="settings-block">/);
  assert.match(html, /aria-label="Wording"><h3>Wording<\/h3><div class="settings-block">/);
  assert.match(html, /aria-label="Lien waivers"><h3>Lien waivers<\/h3><div class="settings-block">/);
  assert.doesNotMatch(html, /Business name|Invoice prefix|Unlock estimate/);
  assert.doesNotMatch(html, /Synthetic terms for \{contractAmount\}/);
  assert.match(html, /id="setting-signer-name"[^>]*value="Sample Signer"/);
  assert.match(html, /for="setting-signer-name">Signer<\/label>/);
  assert.match(html, /id="setting-signer-title"[^>]*value="Sample Role"/);
  assert.match(html, /for="setting-signer-title">Signer&#x27;s title<\/label>/);
  assert.doesNotMatch(html, /Waiver signer|Contract signer/);
  const businessSection = settingsModel('business').current;
  assert.equal(businessSection.id, 'business');
  const business = renderToStaticMarkup(createElement(SettingsForm, { section: businessSection, settings, send }));
  assert.match(business, /id="setting-business-website"[^>]*value="builder\.example\.test"/);
  assert.match(business, /No logo\. The business name prints in its place\./);
  assert.match(business, /aria-label="Washington Notice to Customer"/);
  assert.match(business, /for="setting-contractor-registration-number">Contractor registration number<\/label>/);
  assert.match(business, /id="setting-contractor-registration-expiration"[^>]*value=""/);
  assert.match(business, /id="setting-contractor-bond-or-deposit"[^>]*inputMode="decimal"/i);
  assert.doesNotMatch(business, /id="setting-signer-name"/);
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

test('each settings write contains only the edited field and keeps numbers numeric', async () => {
  const { rowPatch } = await load<SettingsModule>('/src/billing/SettingsScreen.tsx');
  assert.deepEqual(rowPatch(['business', 'phone'], '555-0100'), { input: { business: { phone: '555-0100' } } });
  assert.deepEqual(rowPatch(['business', 'address'], '1 Example Way\nSampletown'), { input: { business: { address: '1 Example Way\nSampletown' } } });
  assert.deepEqual(rowPatch(['business', 'signerName'], ''), { input: { business: { signerName: '' } } });
  assert.deepEqual(rowPatch(['business', 'signerTitle'], 'Sample Role'), { input: { business: { signerTitle: 'Sample Role' } } });
  assert.deepEqual(rowPatch(['business', 'website'], 'builder.example.test'), { input: { business: { website: 'builder.example.test' } } });
  assert.deepEqual(rowPatch(['prefix'], 'SYN-'), { input: { prefix: 'SYN-' } });
  assert.deepEqual(rowPatch(['nextNumber'], ' 123 '), { input: { nextNumber: 123 } });
  assert.match(rowPatch(['nextNumber'], '9007199254740992').error ?? '', /whole number/);
  assert.match(rowPatch(['prefix'], 'BAD PREFIX').error ?? '', /letters, digits/);
});

test('notice field edits send one explicit clear or an exact date or cents value', async () => {
  const { rowPatch } = await load<SettingsModule>('/src/billing/SettingsScreen.tsx');
  assert.deepEqual(rowPatch(['business', 'contractorRegistrationNumber'], ' SYN-WA-0042 '), {
    input: { business: { contractorRegistrationNumber: 'SYN-WA-0042' } },
  });
  const date = ['business', 'contractorRegistrationExpirationDate'] as const;
  assert.deepEqual(rowPatch(date, '2028-02-29'), { input: { business: { contractorRegistrationExpirationDate: '2028-02-29' } } });
  assert.deepEqual(rowPatch(date, ''), { input: { business: { contractorRegistrationExpirationDate: null } } });
  assert.match(rowPatch(date, '2027-02-29').error ?? '', /real date/);
  const amount = ['business', 'contractorBondOrDepositCents'] as const;
  for (const [text, cents] of [['', null], ['0', 0], ['0.01', 1], ['1,234.5', 123450],
    ['$12,345.67', 1234567], ['$90,071,992,547,409.91', Number.MAX_SAFE_INTEGER]] as const) {
    assert.deepEqual(rowPatch(amount, text), { input: { business: { contractorBondOrDepositCents: cents } } });
  }
  for (const text of ['$', '-1', '1.001', '1e2', '90071992547409.92', '0,01', '12,34.56', '1,,234', '1,234.5,6']) {
    assert.ok(rowPatch(amount, text).error, text);
  }
});

test('the wording dialog shows full text, allowed fields and a named refusal with Save and Cancel', async () => {
  const { WordingEditor } = await load<typeof import('./WordingDialog.tsx')>('/src/billing/WordingDialog.tsx');
  const html = renderToStaticMarkup(createElement(WordingEditor, {
    title: 'Contract wording',
    paper: 'contract.terms',
    draft: { slots: { body: 'First line.\nSecond line.' } },
    sample: true,
    pending: false,
    error: 'contract.terms.body does not allow {typo}.',
    onChange: () => undefined,
    onClose: () => undefined,
    onSubmit: () => undefined,
  }));
  assert.match(html, /<dialog [^>]*aria-labelledby/);
  assert.match(html, /<textarea [^>]*aria-invalid="true"[^>]*>First line\.\nSecond line\.<\/textarea>/);
  assert.match(html, /<code>\{customer\}<\/code>.*<code>\{contractAmount\}<\/code>/);
  assert.match(html, /role="alert">contract\.terms\.body does not allow \{typo\}\.<\/p>/);
  assert.match(html, /SAMPLE WORDING\. NOT FOR USE\./);
  assert.match(html, /type="button"[^>]*>Cancel<\/button>/);
  assert.match(html, /type="submit"[^>]*>Save<\/button>/);
});

test('Documents rows show unloaded, loaded and sample summaries without wording text', async () => {
  const { DocumentsRows, wordingSummary } = await load<typeof import('./DocumentsSettings.tsx')>('/src/billing/DocumentsSettings.tsx');
  const facts = { loaded: false, sample: null, source: null, loadedAt: null, loadedBy: null, sha256: null };
  const plate = { ...facts, filledSlots: [] };
  const loaded = { ...plate, loaded: true, loadedAt: '2026-11-30T16:00:00Z', sample: false };
  assert.equal(wordingSummary(plate), 'Not loaded. This document cannot be printed yet.');
  assert.equal(wordingSummary(plate, true), 'Not loaded.');
  assert.equal(wordingSummary(loaded), 'Loaded 11/30/2026.');
  assert.equal(wordingSummary({ ...loaded, sample: true }), 'Sample wording. Cannot be issued.');
  assert.equal(wordingSummary({ ...facts, rowCount: 0 }), 'Not loaded.');
  assert.equal(wordingSummary({ ...loaded, rowCount: 12 }), 'Loaded 11/30/2026. 12 rows.');
  assert.equal(wordingSummary({ ...loaded, sample: true, rowCount: 1 }), 'Sample wording. 1 row.');
  const html = renderToStaticMarkup(createElement(DocumentsRows, { initial: {
    revision: 1, waiverOnEveryDraw: true, papers: {
      'waiver.conditional_progress': loaded, 'waiver.conditional_final': plate,
      'waiver.unconditional_progress': { ...loaded, sample: true }, 'contract.terms': plate,
      'contract.defect_notice': loaded, 'contract.customer_notice': { ...loaded, sample: true },
      'draw.authorization': plate, 'change_order.authorization': plate, 'proposal.allowance_disclosure': plate,
    }, lists: { 'proposal.exclusions': { ...facts, rowCount: 0 } },
  }, reload: () => undefined, render: (rows) => Object.values(rows) }));
  assert.match(html, /aria-label="View Contract terms"[^>]*>View<\/button>/);
  assert.match(html, /Construction defect notice.*Loaded 11\/30\/2026\.<\/[^>]+>.*aria-label="View Construction defect notice"/);
  assert.match(html, /Notice to Customer.*Sample wording\. Cannot be issued\.<\/[^>]+>.*aria-label="View Notice to Customer"/);
  assert.match(html, /Draw authorization.*Not loaded\.<\/[^>]+>.*aria-label="View Draw authorization"/);
  assert.match(html, /Change order authorization.*Not loaded\.<\/[^>]+>.*aria-label="View Change order authorization"/);
  assert.match(html, /Proposal allowance disclosure.*Not loaded\.<\/[^>]+>.*aria-label="View Proposal allowance disclosure"/);
  assert.match(html, /aria-label="View Standard exclusions"[^>]*>View<\/button>/);
  assert.match(html, /role="switch"[^>]*checked/);
  assert.match(html, />Load…<\/button>/);
  assert.doesNotMatch(html, /<textarea/);
});

test('the shared settings row exposes its optional control kind and keeps its label and description', async () => {
  const { SettingsRow } = await load<typeof import('../shell/SettingsRow.tsx')>('/src/shell/SettingsRow.tsx');
  for (const kind of [undefined, 'number', 'short-text', 'long-text', 'select', 'switch'] as const) {
    const html = renderToStaticMarkup(createElement(SettingsRow, {
      id: 'sample', title: 'Sample setting', description: 'Sample description.',
      inputId: 'sample-control', kind,
      children: kind === 'select'
        ? createElement('select', { id: 'sample-control' },
          createElement('option', null, 'Short'), createElement('option', null, 'A longer option'))
        : createElement('input', { id: 'sample-control' }),
    }));
    assert.match(html, /<label for="sample-control">Sample setting<\/label>/);
    assert.match(html, /id="setting-sample-description">Sample description\.<\/span>/);
    assert.match(html, /id="sample-control"/);
    if (kind) assert.ok(html.includes(`data-control-kind="${kind}"`));
    else assert.doesNotMatch(html, /data-control-kind/);
  }
});

test('a settings refusal and Revert belong to the affected row only', async () => {
  const { SettingsRow } = await load<typeof import('../shell/SettingsRow.tsx')>('/src/shell/SettingsRow.tsx');
  const html = renderToStaticMarkup(createElement(Fragment, null,
    createElement(SettingsRow, {
      id: 'prefix', title: 'Invoice prefix', description: 'Goes in front of every invoice number.', children: 'BAD PREFIX',
      refusal: { message: 'Use up to 12 letters, digits or "-".', revert: () => undefined },
    }),
    createElement(SettingsRow, {
      id: 'nextNumber', title: 'Next number', description: 'The next invoice takes this number. It only moves up.', children: '1',
    }),
  ));
  const [refusedRow, otherRow] = html.split('data-setting="nextNumber"');
  assert.match(refusedRow!, /data-setting="prefix".*id="setting-prefix-error" role="alert".*>Revert<\/button>/);
  assert.match(refusedRow!, /class="settings-control">BAD PREFIX<\/div><div class="settings-refusal">/);
  assert.doesNotMatch(otherRow!, /role="alert"|Revert/);
});
