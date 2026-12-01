/**
 * The shared cells and the wrapper's redraw rule. Loaded through Vite's server-side module loader, as the other
 * screen tests are.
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
  vite = await createServer({ root, configFile: false, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] } });
});

after(async () => {
  await vite?.close();
});

type GridModule = typeof import('./SheetGrid.tsx');
type CellsModule = typeof import('./cells.tsx');

test('a changed value redraws the grid only in a column that sorts; keys, order and classes always do', async () => {
  const { redrawSignature } = await vite.ssrLoadModule('/src/grid/SheetGrid.tsx') as GridModule;
  const columns = [
    { key: 'item', title: 'Item', type: 'text' as const, width: 200, sortable: false },
    { key: 'quantity', title: 'Quantity', type: 'number' as const, width: 100, sortable: false },
    { key: 'total', title: 'Total', type: 'cents' as const, width: 100 },
  ];
  const rows = (quantity: number, total: number, className = 'line') => [{ key: 'a', className, values: { item: 'Materials', quantity, total } }, { key: 'b', values: { item: 'Doors', quantity: 1, total: 5 } }];
  const base = redrawSignature(rows(10, 100), columns);
  assert.equal(redrawSignature(rows(11, 100), columns), base, 'typing a quantity never moves the cell nodes');
  assert.notEqual(redrawSignature(rows(10, 200), columns), base, 'a value the sheet sorts by is handed to the grid');
  assert.notEqual(redrawSignature(rows(10, 100, 'line tone-red'), columns), base, 'a row class changes the grid row');
  assert.notEqual(redrawSignature([...rows(10, 100)].reverse(), columns), base, 'order');
});

test('a cell you can change is a flat box that carries its state for the corner mark; a refused value has its line', async () => {
  const { CellInput, CellMessage } = await vite.ssrLoadModule('/src/grid/cells.tsx') as CellsModule;
  const cell = (state: 'saved' | 'pending' | 'refused') => renderToStaticMarkup(createElement(CellInput, { row: 'line:a', column: 'quantity', label: 'Materials quantity', text: '7', saved: '7', state, inputMode: 'numeric', onText: () => undefined, onCommit: () => undefined, onRevert: () => undefined }));
  assert.match(cell('saved'), /^<span class="cell-edit" data-cell-state="saved"><input data-cell-input="" aria-label="Materials quantity" inputMode="numeric" autoComplete="off" spellCheck="false" value="7"\/><\/span>$/);
  assert.match(cell('refused'), /data-cell-state="refused"><input data-cell-input="" aria-label="Materials quantity" aria-invalid="true"/);
  assert.match(cell('pending'), /data-cell-state="pending"/);
  const message = renderToStaticMarkup(createElement(CellMessage, { onRevert: () => undefined, children: 'Enter a whole quantity' }));
  assert.equal(message, '<span class="cell-message" role="alert"><span class="cell-message-text">Enter a whole quantity</span><button type="button" class="cell-message-revert">Revert</button></span>');
});
