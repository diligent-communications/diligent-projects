import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLayoutVisit, defaultView, discardOldLayouts, grownColumns, helperWidthFor, keptLayout, roomForGrowth, viewKey, type SheetColumn } from './layout.ts';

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
  const open = (name: string, session = visit) => session(name, 'wide', columns, columns, 1280, narrow);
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

test('opening or closing the helper pane never changes a growing column: the room is the sheet with the pane beside it', () => {
  const estimate: SheetColumn[] = [
    { key: 'item', title: 'Item', type: 'text', width: 132, grow: true },
    { key: 'quantity', title: 'Quantity', type: 'number', width: 72 },
    { key: 'charge', title: 'Charge', type: 'cents', width: 108 },
  ];
  for (const window of [1280, 1440, 1920]) {
    const closed = window - 192 - 32; // the sheet beside the sidebar, inside the 16 px gutters
    const open = closed - helperWidthFor(window);
    assert.equal(roomForGrowth(closed, window, false), roomForGrowth(open, window, true), `${window} px: the same room, pane open or closed`);
    assert.deepEqual(grownColumns(estimate, roomForGrowth(closed, window, false)), grownColumns(estimate, roomForGrowth(open, window, true)));
    // With the pane open the grown sheet still fits beside it, a page scroll bar included.
    const grown = grownColumns(estimate, roomForGrowth(open, window, true));
    assert.ok(grown.reduce((sum, column) => sum + column.width, 0) + 2 + 15 <= open, `${window} px: fits beside the pane`);
  }
  // Below 1200 px the pane opens over the sheet and takes no room from it.
  assert.equal(roomForGrowth(900, 1100, false), roomForGrowth(900, 1100, true));
});

test('a saved layout never keeps a width that was only the spare room of that moment', () => {
  const items = new Map<string, string>();
  const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key) };
  const declared: SheetColumn[] = [
    { key: 'item', title: 'Item', type: 'text', width: 132, grow: true },
    { key: 'quantity', title: 'Quantity', type: 'number', width: 72 },
  ];
  const grown = grownColumns(declared, 132 + 72 + 2 + 300);
  assert.equal(grown[0]!.width, 420);
  const store = createLayoutVisit(() => storage)('estimate', 'wide', declared, grown, 506, { main: 'item', side: 'quantity', sideWidth: 72 });
  // Hiding a column makes the grid save every column's width, the grown one too.
  store.save({ columns: [{ key: 'item', width: 420 }, { key: 'quantity', width: 72, hidden: true }] });
  assert.equal(store.saveView(), true);
  const savedColumns = () => JSON.parse(storage.getItem(viewKey('estimate'))!).columns;
  assert.deepEqual(savedColumns(), [{ key: 'item' }, { key: 'quantity', width: 72, hidden: true }], 'the grown width is not kept');
  // A width the person chose for the growing column is theirs and is kept.
  store.save({ columns: [{ key: 'item', width: 200 }, { key: 'quantity', width: 72 }] });
  assert.equal(store.saveView(), true);
  assert.deepEqual(savedColumns(), [{ key: 'item', width: 200 }, { key: 'quantity', width: 72 }]);
});
