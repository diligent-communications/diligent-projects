import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultView, grownColumns, keptLayout, layoutKey, layoutStore, type SheetColumn } from './layout.ts';

const columns: SheetColumn[] = [
  { key: 'number', title: 'Number', type: 'text', width: 130 },
  { key: 'customer', title: 'Customer', type: 'text', width: 220 },
  { key: 'total', title: 'Total', type: 'cents', width: 128 },
  { key: 'open', title: 'Open', type: 'action', width: 80, sortable: false },
];
const narrow = { main: 'number', side: 'total', sideWidth: 124 };

test('a sheet opens with every column on a wide screen and two columns on a phone', () => {
  assert.deepEqual(defaultView('wide', 1200, columns, narrow).columns.map((one) => one.key), ['number', 'customer', 'total', 'open']);
  assert.deepEqual(defaultView('narrow', 360, columns, narrow).columns, [{ key: 'number', width: 234 }, { key: 'total', width: 124 }]);
  assert.equal(defaultView('narrow', 200, columns, narrow).columns[0]?.width, 160, 'the main cell keeps a least width');
});

test('the layout store keeps only known column keys, whole widths in range, hidden flags, pins and one sort', () => {
  const kept = keptLayout({
    columns: [
      { key: 'customer', width: 300, hidden: true, extra: 'x' },
      { key: 'customer', width: 10 },
      { key: 'number', width: 12.5, pin: 'left' },
      { key: 'unknown', width: 100 },
      { key: 'total', width: 5000, pin: 'middle' },
      null,
    ],
    sort: [{ key: 'open', dir: 'asc' }, { key: 'total', dir: 'desc' }, { key: 'number', dir: 'asc' }],
    group: 'customer',
    filters: [{ anything: true }],
    script: '<b>',
  }, columns);
  assert.deepEqual(kept, {
    columns: [{ key: 'customer', width: 300, hidden: true }, { key: 'number', pin: 'left' }, { key: 'total' }],
    sort: [{ key: 'total', dir: 'desc' }],
    group: '',
    filters: [],
  });
  assert.equal(keptLayout(null, columns), null);
  assert.equal(keptLayout({ columns: 'no' }, columns), null);
});

test('a layout is kept per sheet and screen width on this device, and forgotten when it is the first again', () => {
  const items = new Map<string, string>();
  const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key) };
  const wide = layoutStore(storage, 'invoices', 'wide', columns);
  wide.save({ columns: [{ key: 'customer', hidden: true }], sort: [{ key: 'number', dir: 'asc' }] });
  assert.deepEqual(wide.load(), { columns: [{ key: 'customer', hidden: true }], sort: [{ key: 'number', dir: 'asc' }], group: '', filters: [] });
  assert.equal(layoutStore(storage, 'invoices', 'narrow', columns).load(), null, 'a phone keeps its own layout');
  assert.ok(items.has(layoutKey('invoices', 'wide')));
  wide.save(null);
  assert.equal(wide.load(), null, 'Reset layout forgets the kept one');
  items.set(layoutKey('invoices', 'wide'), '{not json');
  assert.equal(wide.load(), null, 'an unreadable layout is the first layout');
  const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('full'); }, removeItem: () => undefined };
  const store = layoutStore(broken, 'invoices', 'wide', columns);
  assert.equal(store.load(), null);
  assert.doesNotThrow(() => store.save({ columns: [] }));
});

test('a growing column takes the room the others leave, in 16 px steps, and never shrinks below its width', () => {
  const sheet: SheetColumn[] = [
    { key: 'item', title: 'Item', type: 'text', width: 132, grow: true },
    { key: 'qty', title: 'Quantity', type: 'number', width: 72 },
    { key: 'after', title: 'After', type: 'text', width: 96, grow: true },
  ];
  const used = 132 + 72 + 96 + 2;
  assert.deepEqual(grownColumns(sheet, used + 10), sheet, 'no step of spare room: as declared');
  assert.deepEqual(grownColumns(sheet, used - 200), sheet, 'too narrow: as declared, the sheet scrolls as before');
  const grown = grownColumns(sheet, used + 100);
  assert.deepEqual(grown.map((column) => column.width), [132 + 48, 72, 96 + 48], 'the spare 100 px is shared, 48 px each');
  assert.equal(grownColumns(columns, 2000), columns, 'a sheet with no growing column is unchanged');
});
