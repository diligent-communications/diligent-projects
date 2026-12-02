import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { createLayoutVisit, defaultView, viewKey, type SheetColumn } from './layout.ts';
import { openRowsStore } from './open-rows.ts';
import { rowToggleKey } from './row-toggle-keys.ts';

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

const columns: SheetColumn[] = [
  { key: 'label', title: 'Item', type: 'text', width: 220 },
  { key: 'draw-1', title: 'Draw 1', type: 'cents', width: 125 },
  { key: 'draw-2', title: 'Draw 2', type: 'cents', width: 135 },
  { key: 'draw-3', title: 'Draw 3', type: 'cents', width: 145, hidden: true },
  { key: 'total', title: 'Total', type: 'cents', width: 180 },
];
const narrow = { main: 'label', side: 'total', sideWidth: 144 };

test('new columns use the nearest kept predecessor, preserve the kept layout, and prune retired columns on save', () => {
  const storage = memoryStorage();
  const key = viewKey('fixture');
  storage.setItem(key, JSON.stringify({ columns: [
    { key: 'total', width: 190 }, { key: 'retired', width: 100 }, { key: 'draw-1', width: 160 },
  ] }));
  const open = createLayoutVisit(() => storage);
  const store = open('fixture', 'wide', columns, 1200, narrow);
  const expected = [
    { key: 'label', width: 220 }, { key: 'total', width: 190 }, { key: 'draw-1', width: 160 },
    { key: 'draw-2', width: 135 }, { key: 'draw-3', width: 145, hidden: true },
  ];
  assert.deepEqual(store.load()?.columns, expected);
  const changed = [{ key: 'label', width: 243 }, ...expected.slice(1), { key: 'retired', width: 100 }];
  store.save({ columns: changed });
  assert.equal(store.saveView(), true);
  assert.deepEqual(JSON.parse(storage.getItem(key)!).columns, changed.slice(0, -1));
  const nextColumns = columns.filter(({ key }) => key !== 'draw-2').map((column) => ({ ...column }));
  nextColumns.splice(2, 0, { key: 'draw-4', title: 'Draw 4', type: 'cents', width: 130 });
  assert.deepEqual(open('fixture', 'wide', nextColumns, 1200, narrow).load()?.columns, [
    ...changed.slice(0, 3), { key: 'draw-4', width: 130 }, changed[4],
  ]);
});

test('a column declared hidden is available in the standard view and stays hidden until shown', () => {
  const storage = memoryStorage();
  const defaults = defaultView('wide', 1200, columns, narrow).columns;
  assert.deepEqual(defaults.find(({ key }) => key === 'draw-3'), { key: 'draw-3', width: 145, hidden: true });
  storage.setItem(viewKey('fixture'), JSON.stringify({ columns: [{ key: 'label', width: 230 }] }));
  const store = createLayoutVisit(() => storage)('fixture', 'wide', columns, 1200, narrow);
  assert.equal(store.load()?.columns.find(({ key }) => key === 'draw-3')?.hidden, true);
  store.save({ columns: defaults.map((column) => column.key === 'draw-3' ? { key: 'draw-3', width: 145 } : column) });
  assert.deepEqual(store.load()?.columns.find(({ key }) => key === 'draw-3'), { key: 'draw-3', width: 145 });
});

test('a phone never reads or writes layouts and only shows extra columns chosen for the visit', () => {
  const oldKey = 'projects.sheet-layout.v1:fixture:narrow';
  const storage = memoryStorage();
  const defaults = defaultView('narrow', 360, columns, narrow).columns;
  assert.deepEqual(defaults.map(({ key }) => key), ['label', 'total']);
  for (const old of [null, JSON.stringify({ columns: [{ key: 'draw-3' }] })]) {
    if (old) storage.setItem(oldKey, old);
    let accesses = 0;
    const visit = createLayoutVisit(() => { accesses++; return storage; });
    const open = (shape = narrow) => visit('fixture', 'narrow', columns, 360, shape);
    assert.equal(open().load(), null);
    const store = open();
    const shown = [...defaults, { key: 'draw-1', width: 190 }];
    store.save({ columns: shown });
    assert.equal(store.changed(), false);
    assert.equal(store.saveView(), false);
    assert.deepEqual(open().load()?.columns, shown);
    assert.deepEqual(open({ ...narrow, side: 'draw-2' }).load()?.columns, [
      defaults[0], { key: 'draw-2', width: narrow.sideWidth }, shown[2],
    ]);
    assert.equal(accesses, 0);
    assert.equal(storage.getItem(oldKey), old);
    assert.equal(storage.getItem(viewKey('fixture')), null);
  }
});

test('open rows round trip by sheet, pruning keys that no longer exist', () => {
  const storage = memoryStorage();
  const store = openRowsStore('items', storage);
  assert.deepEqual(store.load(), new Set());
  store.save(new Set(['first', 'second', 'retired']), new Set(['first', 'second', 'closed']));
  assert.equal(storage.getItem('projects.sheet-open.v1:items'), '["first","second"]');
  assert.deepEqual(openRowsStore('items', storage).load(), new Set(['first', 'second']));
  assert.deepEqual(openRowsStore('other', storage).load(), new Set());
});

test('missing, malformed or blocked storage leaves rows closed and a rejected save is harmless', () => {
  const storage = memoryStorage();
  for (const value of ['{', '"first"', '["first",1]']) {
    storage.setItem('projects.sheet-open.v1:items', value);
    assert.deepEqual(openRowsStore('items', storage).load(), new Set());
  }
  const fail = () => { throw new Error('Unusable storage'); };
  const blocked = openRowsStore('items', { getItem: fail, setItem: fail });
  assert.deepEqual(blocked.load(), new Set());
  assert.doesNotThrow(() => blocked.save(new Set(['first']), new Set(['first'])));
  assert.deepEqual(openRowsStore('items', null).load(), new Set());
});

test('toggle keys work the same open and closed except for the directional open and close actions', () => {
  const keys = ['Enter', ' ', 'ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'Tab'];
  assert.deepEqual(keys.map((key) => rowToggleKey(key, false)), ['click', 'click', 'open', 'stay', 'previous', 'next', null]);
  assert.deepEqual(keys.map((key) => rowToggleKey(key, true)), ['click', 'click', 'stay', 'close', 'previous', 'next', null]);
});

test('phone row taps reuse the only title action and never forward a control tap', async () => {
  const vite = await createServer({ root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false,
    logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] } });
  try {
    const { phoneRowAction } = await vite.ssrLoadModule('/src/grid/SheetGrid.tsx') as typeof import('./SheetGrid.tsx');
    const sheet = {} as HTMLElement;
    const title = {} as HTMLElement;
    const hit = (part: string, owner = sheet, action: HTMLElement | null = title) => ({
      closest(selector: string) {
        if (selector === '.tabulator-row') return { closest: () => owner, querySelector: () => action };
        return selector.split(', ').includes(part) ? this : null;
      },
    }) as unknown as Element;
    assert.equal(phoneRowAction(hit('span'), sheet), title);
    assert.equal(phoneRowAction(hit('span', {} as HTMLElement), sheet), null);
    assert.equal(phoneRowAction(hit('span', sheet, null), sheet), null);
    for (const control of ['a', 'button', 'input', 'label', '[role="switch"]', '[role="menu"]']) {
      assert.equal(phoneRowAction(hit(control), sheet), null, control);
    }
  } finally {
    await vite.close();
  }
});

test('Up and Down focus the nearest item across open cost lines and a category band', async () => {
  const vite = await createServer({ root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false,
    logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] } });
  try {
    const { RowToggle } = await vite.ssrLoadModule('/src/grid/RowToggle.tsx') as typeof import('./RowToggle.tsx');
    const rows = ['first item', 'materials line', 'labour line', 'category band', 'second item'];
    let focused = '';
    const siblings = rows.map((name) => ({
      previousElementSibling: null as object | null,
      nextElementSibling: null as object | null,
      querySelector: (selector: string) => selector === '.row-toggle' && name.endsWith('item')
        ? { focus: () => { focused = name; } } : null,
    }));
    for (const [index, row] of siblings.entries()) {
      row.previousElementSibling = siblings[index - 1] ?? null;
      row.nextElementSibling = siblings[index + 1] ?? null;
    }
    function press(key: string, index: number) {
      focused = rows[index]!;
      const toggle = RowToggle({ name: focused, expanded: index === 0, onToggle: () => assert.fail('arrows should only move focus') });
      toggle.props.onKeyDown({ key, stopPropagation() {}, preventDefault() {}, currentTarget: {
        closest: (selector: string) => selector === '.tabulator-row' ? siblings[index] : null,
      } });
      return focused;
    }
    assert.equal(press('ArrowUp', 0), 'first item');
    assert.equal(press('ArrowDown', 0), 'second item');
    assert.equal(press('ArrowUp', 4), 'first item');
    assert.equal(press('ArrowDown', 4), 'second item');
  } finally {
    await vite.close();
  }
});
