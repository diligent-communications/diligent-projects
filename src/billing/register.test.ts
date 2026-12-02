/**
 * The Invoices register on the grid: its rows, what they sort by, and what each cell shows on a wide screen and on a
 * phone. Loaded through Vite's server-side module loader, as the other Billing screen tests are.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { grownColumns } from '../grid/column-widths.ts';
import type { InvoiceRow } from './http-transport.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
let vite: ViteDevServer;

before(async () => {
  vite = await createServer({ root, configFile: false, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] } });
});

after(async () => {
  await vite?.close();
});

type ScreenModule = typeof import('./InvoicesScreen.tsx');
type GridModule = typeof import('../grid/SheetGrid.tsx');

const row = (overrides: Partial<InvoiceRow>): InvoiceRow => ({
  invoiceId: 'inv-1', kind: 'standalone', status: 'issued', revision: 1, number: 'SYN-0101', issueDate: '2026-11-30', customerId: 'c1', customerName: 'Sample Customer',
  jobId: 'SYN-JOB-1', drawNumber: null, totalCents: 1_234_567, replacesInvoiceId: null, replacesNumber: null, replacedByInvoiceId: null, replacedByNumber: null, ...overrides,
});

test('each invoice is a grid row that sorts by its own values, with money in cents and missing as null', async () => {
  const { registerRows, registerColumns } = await vite.ssrLoadModule('/src/billing/InvoicesScreen.tsx') as ScreenModule;
  assert.deepEqual(registerColumns.map((column) => [column.key, column.type]), [['number', 'text'], ['date', 'text'], ['customer', 'text'], ['for', 'text'], ['total', 'cents'], ['status', 'text']]);
  for (const [room, work] of [[1681, 721], [1201, 241]] as const) {
    assert.deepEqual(grownColumns(registerColumns, room, [], room, new Map([['customer', 366]])).map(({ width }) => width), [130, 112, 366, work, 128, 224]);
  }
  const rows = registerRows([
    row({}),
    row({ invoiceId: 'inv-2', kind: 'draw', drawNumber: 2, status: 'void', number: 'SYN-0102', replacedByNumber: 'SYN-0103', totalCents: 50_000 }),
    row({ invoiceId: 'inv-3', status: 'draft', number: null, issueDate: null, customerName: null, jobId: null, totalCents: null }),
  ]);
  assert.deepEqual(rows.map((one) => one.key), ['inv-1', 'inv-2', 'inv-3']);
  assert.deepEqual(rows.map((one) => one.className), ['register-row is-issued', 'register-row is-void', 'register-row is-draft']);
  assert.deepEqual(rows[0]!.values, { number: 'SYN-0101', date: '2026-11-30', customer: 'Sample Customer', for: 'SYN-JOB-1', total: 1_234_567, status: 'Issued' });
  assert.deepEqual(rows[2]!.values, { number: '', date: '', customer: '', for: '', total: null, status: 'Draft' });

  const cells = (index: number, key: string) => renderToStaticMarkup(createElement(Fragment, null, rows[index]!.cells[key]));
  assert.match(cells(0, 'number'), /<a class="row-title" href="#\/billing\/invoice\/inv-1">SYN-0101<span class="row-narrow-inline"> · Sample Customer<\/span><\/a><span class="row-narrow">11\/30\/2026 · SYN-JOB-1<\/span>/, 'a phone shows the invoice on two lines');
  assert.match(cells(0, 'total'), /<div class="cell cell-money cell-side"><span>\$12,345\.67<\/span><span class="row-narrow"><span class="status-word tone-green">Issued<\/span><\/span><\/div>/, 'total and status on the right');
  assert.match(cells(1, 'status'), /<span class="status-word tone-red">Void<\/span><span class="muted">replaced by SYN-0103<\/span>/);
  assert.ok(registerColumns.find((column) => column.key === 'status')!.width >= 220, 'Status holds "Void replaced by INV-…" without cutting it');
  assert.match(cells(1, 'for'), /Draw 2 · SYN-JOB-1/);
  assert.match(cells(2, 'total'), /<span class="money-missing">—<\/span>/, 'a missing total is a dash, never zero');
  assert.match(cells(2, 'number'), />Draft<span class="row-narrow-inline"> · No customer<\/span>/);
  assert.match(cells(2, 'status'), /<span class="status-word tone-gray">Draft<\/span>/);
});

test('the wrapper draws the hosts the grid looks for, and nothing of the plain list while the grid starts', async () => {
  const { SheetGrid } = await vite.ssrLoadModule('/src/grid/SheetGrid.tsx') as GridModule;
  const { registerRows, registerColumns } = await vite.ssrLoadModule('/src/billing/InvoicesScreen.tsx') as ScreenModule;
  const html = renderToStaticMarkup(createElement(SheetGrid, { table: 'invoices', label: 'Invoices', columns: registerColumns, narrow: { main: 'number', side: 'total', sideWidth: 124 }, rows: registerRows([row({})]), rowNoun: 'invoices', empty: 'No invoices match.' }));
  assert.match(html, /^<div class="sheet-grid" data-sheet="invoices" data-sheet-state="starting"><div class="sheet-tools" data-grid-toolbar=""><\/div><div data-grid-host="rows" aria-label="Invoices"><\/div><\/div>$/);
});
