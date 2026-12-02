import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLayoutVisit, defaultView, discardOldLayouts, grownColumns, keptLayout, viewKey, type SheetColumn } from './layout.ts';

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

test('a visit keeps edits in memory, and only Save view stores or removes the device view', () => {
  const items = new Map<string, string>();
  const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key) };
  const visit = createLayoutVisit(() => storage);
  const open = (name: string, session = visit) => session(name, 'wide', columns, 1280, narrow);
  const wide = open('invoices');
  const standard = defaultView('wide', 1280, columns, narrow).columns;
  const layout = { columns: standard.map((column) => column.key === 'customer' ? { ...column, width: 305, hidden: true as const, pin: 'right' as const } : column), sort: [{ key: 'number', dir: 'asc' }] };
  assert.equal(wide.changed(), false);
  wide.save(layout);
  assert.equal(items.size, 0);
  assert.equal(wide.changed(), true);
  assert.deepEqual(open('invoices').load(), { ...layout, group: '', filters: [] });
  assert.equal(open('invoices', createLayoutVisit(() => storage)).load(), null);
  assert.equal(wide.saveView(), true);
  assert.deepEqual([...items.keys()], [viewKey('invoices')]);
  assert.equal(wide.changed(), false);
  assert.deepEqual(open('invoices', createLayoutVisit(() => storage)).load(), { ...layout, group: '', filters: [] });
  wide.save(null);
  assert.equal(wide.load(), null, 'Reset layout restores the standard layout in this visit');
  assert.equal(wide.changed(), true);
  assert.ok(items.has(viewKey('invoices')), 'Reset layout leaves the saved view alone');
  assert.equal(wide.saveView(), true);
  assert.equal(items.size, 0);
  items.set(viewKey('invoices'), '{not json');
  assert.equal(open('invoices', createLayoutVisit(() => storage)).load(), null, 'an unreadable view opens the standard layout');
  const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('full'); }, removeItem: () => undefined };
  const store = open('invoices', createLayoutVisit(() => broken));
  assert.equal(store.load(), null);
  assert.doesNotThrow(() => store.save(layout));
  assert.equal(store.saveView(), false);
  assert.equal(store.changed(), true);
  assert.deepEqual(store.load()?.sort, layout.sort);

  const first = open('draws:SYN-ONE');
  const second = open('draws:SYN-TWO');
  first.save(layout);
  second.save({ columns: [...standard].reverse() });
  assert.equal(first.saveView(), true);
  assert.equal(second.saveView(), true);
  const next = createLayoutVisit(() => storage);
  assert.deepEqual(open('draws:SYN-ONE', next).load()?.sort, layout.sort);
  assert.deepEqual(open('draws:SYN-TWO', next).load()?.columns.map(({ key }) => key), ['open', 'total', 'customer', 'number']);
});

test('opening the app drops old wide and narrow layouts and leaves other device keys alone', () => {
  const items = new Map([
    ['projects.sheet-layout.v1:jobs:wide', 'wide'], ['projects.sheet-layout.v1:draws:narrow', 'narrow'],
    ['projects.sheet-open.v1:estimate', 'open'], [viewKey('jobs'), 'explicit'], ['theme', 'dark'], ['pane-width', '320'],
  ]);
  const storage = {
    get length() { return items.size; },
    key: (index: number) => [...items.keys()][index] ?? null,
    removeItem: (key: string) => void items.delete(key),
  };
  discardOldLayouts(storage);
  discardOldLayouts(storage);
  assert.deepEqual([...items.values()], ['open', 'explicit', 'dark', '320']);
  assert.doesNotThrow(() => discardOldLayouts({ ...storage, key: () => { throw new Error('blocked'); } }));
});

test('growing columns share every spare pixel and keep their declared floor', () => {
  const sheet: SheetColumn[] = [
    { key: 'item', title: 'Item', type: 'text', width: 132, grow: true },
    { key: 'qty', title: 'Quantity', type: 'number', width: 72 },
    { key: 'after', title: 'After', type: 'text', width: 96, grow: true },
  ];
  const used = 132 + 72 + 96;
  assert.deepEqual(grownColumns(sheet, used + 10).map((column) => column.width), [137, 72, 101]);
  assert.deepEqual(grownColumns(sheet, used - 200), sheet, 'too narrow: the sheet scrolls at the declared widths');
  assert.deepEqual(grownColumns(sheet, used + 101).map((column) => column.width), [183, 72, 146]);
  assert.equal(grownColumns(columns, 2000), columns, 'a sheet with no growing column is unchanged');
  assert.deepEqual(grownColumns(sheet, used + 100, [], 999).map((column) => column.width), [164, 72, 128]);
});

test('the helper gives room to or takes room from only the growing column', () => {
  const estimate: SheetColumn[] = [
    { key: 'item', title: 'Item', type: 'text', width: 132, grow: true },
    { key: 'quantity', title: 'Quantity', type: 'number', width: 72 },
    { key: 'charge', title: 'Charge', type: 'cents', width: 108 },
  ];
  for (const viewport of [1280, 1440, 1920]) {
    const closed = viewport - 192 - 32 - 15 - 2;
    const open = closed - (viewport >= 1440 ? 320 : 288);
    assert.deepEqual(grownColumns(estimate, closed).map((column) => column.width), [closed - 180, 72, 108]);
    assert.deepEqual(grownColumns(estimate, open).map((column) => column.width), [open - 180, 72, 108]);
  }
  assert.deepEqual(grownColumns(estimate, 200), estimate, 'the open panel may leave too little room');
  assert.deepEqual(grownColumns(estimate, 900, [{ key: 'item', width: 240 }]), estimate, 'the view fixes the growing column');
});

test('a saved layout never keeps a width that was only the spare room of that moment', () => {
  const items = new Map<string, string>();
  const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key) };
  const declared: SheetColumn[] = [
    { key: 'item', title: 'Item', type: 'text', width: 132, grow: true },
    { key: 'quantity', title: 'Quantity', type: 'number', width: 72 },
  ];
  const narrow = { main: 'item', side: 'quantity', sideWidth: 72 };
  const visit = createLayoutVisit(() => storage);
  const open = (session = visit) => session('estimate', 'wide', declared, 504, narrow);
  const store = open();
  assert.equal(store.autoWidths(504, 1440).get('item'), 432);
  // Hiding a column makes the grid save every column's width, the grown one too.
  store.save({ columns: [{ key: 'item', width: 432 }, { key: 'quantity', width: 72, hidden: true }] });
  assert.equal(store.saveView(), true);
  const savedColumns = () => JSON.parse(storage.getItem(viewKey('estimate'))!).columns;
  assert.deepEqual(savedColumns(), [{ key: 'item' }, { key: 'quantity', width: 72, hidden: true }], 'the grown width is not kept');
  assert.equal(store.autoWidths(506, 1440).get('item'), 506, 'hiding Quantity gives its space to Item');
  store.save({ columns: [{ key: 'item', width: 432 }, { key: 'quantity', width: 72, hidden: true }], sort: [{ key: 'quantity', dir: 'asc' }] });
  assert.equal(store.load()?.columns[0]?.width, undefined, 'sorting may report the earlier automatic width again');
  // A width the person chose for the growing column is theirs and is kept.
  store.save({ columns: [{ key: 'item', width: 200 }, { key: 'quantity', width: 72 }] });
  assert.equal(open().autoWidths(700, 1440).has('item'), false, 'a manual width stays fixed on a visit');
  assert.equal(store.saveView(), true);
  assert.deepEqual(savedColumns(), [{ key: 'item', width: 200 }, { key: 'quantity', width: 72 }]);
  const reopened = open(createLayoutVisit(() => storage));
  assert.equal(reopened.autoWidths(950, 1920).has('item'), false, 'a saved width stays fixed on reload');
  reopened.save(null);
  assert.equal(reopened.autoWidths(950, 1920).get('item'), 878, 'Reset layout restores growth');
});
