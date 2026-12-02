import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultView, layoutKey, layoutStore, type SheetColumn } from './layout.ts';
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
  const key = layoutKey('fixture', 'wide');
  storage.setItem(key, JSON.stringify({ columns: [
    { key: 'total', width: 190 }, { key: 'retired', width: 100 }, { key: 'draw-1', width: 160 },
  ] }));
  const defaults = defaultView('wide', 1200, columns, narrow).columns;
  const store = layoutStore(storage, 'fixture', 'wide', columns, columns, defaults);
  const expected = [
    { key: 'label', width: 220 }, { key: 'total', width: 190 }, { key: 'draw-1', width: 160 },
    { key: 'draw-2', width: 135 }, { key: 'draw-3', width: 145, hidden: true },
  ];
  assert.deepEqual(store.load()?.columns, expected);
  store.save({ columns: [...expected, { key: 'retired', width: 100 }] });
  assert.deepEqual(JSON.parse(storage.getItem(key)!).columns, expected);
});

test('a column declared hidden is available in the standard view and stays hidden until shown', () => {
  const storage = memoryStorage();
  const defaults = defaultView('wide', 1200, columns, narrow).columns;
  assert.deepEqual(defaults.find(({ key }) => key === 'draw-3'), { key: 'draw-3', width: 145, hidden: true });
  const store = layoutStore(storage, 'fixture', 'wide', columns, columns, defaults);
  store.save({ columns: [{ key: 'label', width: 230 }] });
  assert.equal(store.load()?.columns.find(({ key }) => key === 'draw-3')?.hidden, true);
  store.save({ columns: defaults.map((column) => column.key === 'draw-3' ? { key: 'draw-3', width: 145 } : column) });
  assert.deepEqual(store.load()?.columns.find(({ key }) => key === 'draw-3'), { key: 'draw-3', width: 145 });
});

test('a saved phone layout keeps its hidden columns and shows a new declaration at its declared width', () => {
  const storage = memoryStorage();
  const defaults = defaultView('narrow', 360, columns, narrow).columns;
  assert.deepEqual(defaults.map(({ key }) => key), ['label', 'total']);
  const store = layoutStore(storage, 'fixture', 'narrow', columns, columns, defaults);
  store.save({ columns: [{ key: 'label' }, { key: 'total' }, { key: 'draw-1', hidden: true }] });
  assert.deepEqual(store.load()?.columns, [
    { key: 'label' }, { key: 'total' }, { key: 'draw-1', hidden: true },
    { key: 'draw-2', width: 135 }, { key: 'draw-3', width: 145, hidden: true },
  ]);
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
