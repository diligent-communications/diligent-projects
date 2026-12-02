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

test('the footer follows pending cell text over a saved or offline sheet record', async () => {
  const status = await vite.ssrLoadModule('/src/shell/status.ts') as typeof import('../shell/status.ts');
  const saved = { key: 'draws', name: 'Draws', short: 'Saved', detail: 'Every change to these Draws is saved.', state: 'synced', tone: 'ok' } as const;
  const offline = { ...saved, short: 'Not sent', detail: 'One edit is waiting on this device.', state: 'local', tone: 'busy', action: { label: 'Check now', run: () => undefined } } as const;
  status.setStatusItem(saved);
  const releaseFirst = status.trackPendingSheetEdit(saved.key);
  const releaseSecond = status.trackPendingSheetEdit(saved.key);
  try {
    assert.equal(status.statusItems().find((item) => item.key === saved.key)?.short, 'Not saved');
    status.setStatusItem(offline);
    const pending = () => status.statusItems().find((item) => item.key === saved.key);
    assert.equal(pending()?.short, 'Not saved');
    assert.match(pending()?.detail ?? '', /waiting on this device/);
    assert.equal(pending()?.action, offline.action);
    releaseFirst();
    assert.equal(pending()?.short, 'Not saved', 'the other cell still has uncommitted text');
    releaseSecond();
    assert.equal(pending(), offline, 'committing or reverting the last cell restores the current record status');
  } finally {
    status.removeStatusItem(saved.key);
  }
});

test('equal percent, money and quantity display edits do not count as pending', async () => {
  const { cellHasPendingEdit } = await vite.ssrLoadModule('/src/grid/cells.tsx') as CellsModule;
  const { formatMoney, parseDrawAmount, parsePercent } = await import('../draws/model.ts');
  const { textState } = await import('../draws/client.ts');
  const { quantityEditUnresolved, quantityFieldAfterTyping } = await import('../estimate/quantity-input.ts');
  const cents = (raw: string) => {
    const amount = parseDrawAmount(raw);
    return amount.kind === 'amount' ? amount.cents : null;
  };
  const cases = [
    { saved: '50', typed: '50%', pending: textState('50%', 5000, parsePercent) !== null },
    { saved: formatMoney(2500), typed: '25', pending: textState('25', 2500, cents) !== null },
    { saved: '2', typed: '2.000', pending: quantityEditUnresolved(quantityFieldAfterTyping(2000, '2.000')) },
  ];
  for (const { saved, typed, pending } of cases) {
    assert.notEqual(typed, saved);
    assert.equal(cellHasPendingEdit(pending ? 'pending' : 'saved'), false, typed);
  }
  assert.equal(cellHasPendingEdit(textState('50.01%', 5000, parsePercent) ? 'pending' : 'saved'), true);
  assert.equal(cellHasPendingEdit('refused'), true);
});

test('regression: a blur from a redraw the app causes never saves half-typed text; only the person leaving the cell saves', async () => {
  const { cellBlurHandler } = await vite.ssrLoadModule('/src/grid/cells.tsx') as CellsModule;
  // The saved quantity is 120. A stray "q", then Backspace: the box is empty, its row's class changes, and the grid
  // redraws the row while the box has focus. Removing the box blurs it.
  let sheetRedrawing = true;
  const saved: string[] = [];
  const onBlur = cellBlurHandler({ redrawing: () => sheetRedrawing }, (value) => saved.push(value));
  onBlur({ currentTarget: { value: '', isConnected: true } });
  assert.deepEqual(saved, [], 'the redraw\'s blur saves nothing: the empty text stays pending, 120 stays saved');
  sheetRedrawing = false;
  onBlur({ currentTarget: { value: '', isConnected: false } });
  assert.deepEqual(saved, [], 'a box the grid has taken out of the page saves nothing either');
  onBlur({ currentTarget: { value: '150', isConnected: true } });
  assert.deepEqual(saved, ['150'], 'the person leaving the cell saves what they typed');
});

test('entering an input selects its value once and lets a second click place the caret', async () => {
  const { selectOnEntry } = await vite.ssrLoadModule('/src/grid/cells.tsx') as CellsModule;
  let selection = [0, 0];
  const box = { select: () => { selection = [0, '12'.length]; } };
  selectOnEntry(box, true);
  assert.deepEqual(selection, [0, 2], 'typing 13 replaces both digits of 12');
  selection = [1, 1];
  selectOnEntry(box, false);
  assert.deepEqual(selection, [1, 1], 'a second click can set the caret');
});

test('Enter only moves after acceptance, including an asynchronously refused Draw edit', async () => {
  const { enterAfterCommit } = await vite.ssrLoadModule('/src/grid/cells.tsx') as CellsModule;
  let moves = 0;
  const move = () => { moves += 1; };
  enterAfterCommit(false, move);
  const refusal = Promise.resolve(false);
  enterAfterCommit(refusal, move);
  await refusal;
  assert.equal(moves, 0);
  enterAfterCommit(undefined, move);
  assert.equal(moves, 1, 'a local accepted edit keeps keyboard movement immediate');
  const accepted = Promise.resolve(true);
  enterAfterCommit(accepted, move);
  assert.equal(moves, 1);
  await accepted;
  assert.equal(moves, 2);
});

test('Tab and Up/Down consume a refusal and only traverse after the commit settles', async () => {
  const { moveAfterCommit } = await vite.ssrLoadModule('/src/grid/cells.tsx') as CellsModule;
  const targets: string[] = [];
  for (const direction of ['Tab', 'Up', 'Down']) {
    const move = () => { targets.push(direction); return true; };
    assert.equal(moveAfterCommit(false, move), true);
    const refused = Promise.resolve(false);
    assert.equal(moveAfterCommit(refused, move), true);
    await refused;
  }
  assert.equal(targets.length, 0);
  assert.equal(moveAfterCommit(undefined, () => { targets.push('Tab'); return true; }), true);
  const accepted = Promise.resolve(true);
  assert.equal(moveAfterCommit(accepted, () => { targets.push('Down'); return true; }), true);
  assert.deepEqual(targets, ['Tab']);
  await accepted;
  assert.deepEqual(targets, ['Tab', 'Down']);
  assert.equal(moveAfterCommit(true, () => false), false, 'native Tab can leave the end of a synchronous sheet');
});

test('a marked row-end button is between that row’s last editable cell and the next row for Tab only', async () => {
  const { rowEndColumn, RowEndButton } = await vite.ssrLoadModule('/src/grid/cells.tsx') as CellsModule;
  const { sheetMoveTarget } = await vite.ssrLoadModule('/src/grid/SheetGrid.tsx') as GridModule;
  const rows = [{ key: 'a', editable: ['item', 'cost'], rowEnd: 'helper' }, { key: 'b', editable: ['item', 'cost'] }];
  const columns = ['item', 'cost', 'helper'];
  const target = (row: string, column: string, direction: 'next' | 'prev' | 'down', menuVisible = true) =>
    sheetMoveTarget(rows, columns, (_row, field) => field !== rowEndColumn || menuVisible, { row, column }, direction);
  assert.deepEqual(target('a', 'cost', 'next'), { row: 'a', column: rowEndColumn });
  assert.deepEqual(target('a', rowEndColumn, 'next'), { row: 'b', column: 'item' });
  assert.deepEqual(target('b', 'item', 'prev'), { row: 'a', column: rowEndColumn });
  assert.deepEqual(target('a', rowEndColumn, 'prev'), { row: 'a', column: 'cost' });
  assert.deepEqual(target('a', 'cost', 'down'), { row: 'b', column: 'cost' });
  assert.deepEqual(target('a', 'cost', 'next', false), { row: 'b', column: 'item' });
  assert.match(renderToStaticMarkup(createElement(RowEndButton, { row: 'a', children: 'Menu' })), /data-sheet-row-end=""/);
});
