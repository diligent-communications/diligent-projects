import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateColumns } from '../ui/estimate-sheet.ts';
import { fitColumns, grownColumns } from './column-widths.ts';
import { createLayoutVisit, type SheetColumn } from './layout.ts';

test('Estimate fills the available room, then gives Unit, Lines, Helper, Markup and Tax down to their full-value floors before scrolling', () => {
  for (const [room, item, unit, lines, helper, markup, tax] of [
    [1681, 853, 80, 48, 96, 108, 52], [1361, 533, 80, 48, 96, 108, 52], [1201, 373, 80, 48, 96, 108, 52],
    [1108, 280, 80, 48, 96, 108, 52], [1106, 280, 78, 48, 96, 108, 52], [1102, 280, 78, 44, 96, 108, 52],
    [1086, 280, 78, 44, 80, 108, 52], [1084, 280, 78, 44, 80, 106, 52], [1082, 280, 78, 44, 80, 106, 50],
    [1039, 280, 78, 44, 80, 106, 50], [881, 280, 78, 44, 80, 106, 50],
  ]) {
    const sized = grownColumns(estimateColumns, room!);
    const widths = new Map(sized.map(({ key, width }) => [key, width]));
    assert.deepEqual(['item', 'unit', 'lines', 'helper', 'markup', 'tax'].map((key) => widths.get(key)), [item, unit, lines, helper, markup, tax], `${room} px`);
    assert.ok(sized.every((column) => column.width >= (column.minWidth ?? 0)));
    for (const key of ['unitCost', 'cost', 'charge']) assert.equal(widths.get(key), 108);
    assert.equal(sized.reduce((sum, column) => sum + column.width, 0), Math.max(1082, room!));
  }
});

test('measured name width stops at its cap and leaves only the remainder to the filler', () => {
  const columns: SheetColumn[] = [
    { key: 'name', title: 'Name', type: 'text', width: 280, minWidth: 280, maxWidth: 420, fitText: true, shrink: 1 },
    { key: 'detail', title: 'Detail', type: 'text', width: 100, grow: true },
  ];
  for (const [room, text, widths] of [
    [1000, 180, [280, 720]], [1000, 379, [379, 621]], [1000, 500, [420, 580]], [440, 500, [340, 100]], [240, 500, [280, 100]],
  ] as const) {
    assert.deepEqual(grownColumns(columns, room, [], 1440, new Map([['name', text]])).map(({ width }) => width), widths);
  }
});

test('resizing a sheet recomputes automatic widths without adding them to a saved view', () => {
  const visit = createLayoutVisit(() => null)('estimate', 'wide', estimateColumns, 1199, { main: 'item', side: 'quantity', sideWidth: 112 });
  const widths = visit.autoWidths(1039, 1280);
  assert.equal(widths.get('unit'), 78);
  visit.save({ columns: estimateColumns.map(({ key, width, pin }) => ({ key, width: widths.get(key) ?? width, pin })) });
  assert.equal(visit.changed(), false);
  assert.equal(visit.load()?.columns.find(({ key }) => key === 'unit')?.width, undefined);
  assert.equal(visit.autoWidths(1199, 1440).get('unit'), 80);
  assert.equal(visit.autoWidths(1199, 1440).get('item'), 371);
});

test('a view saved below the full-value floors reopens at the floors without changing the saved view', () => {
  const below = [{ key: 'unit', width: 56 }, { key: 'markup', width: 88 }, { key: 'tax', width: 44 }];
  for (const [room, viewport] of [[1681, 1920], [1199, 1440], [1039, 1280]]) {
    const kept = new Map(fitColumns(estimateColumns, room, below, viewport).columns.map(({ key, width }) => [key, width]));
    assert.deepEqual(['unit', 'markup', 'tax'].map((key) => kept.get(key)), [78, 106, 50], `${viewport} px`);
  }
  const visit = createLayoutVisit(() => null)('estimate', 'wide', estimateColumns, 1199, { main: 'item', side: 'quantity', sideWidth: 112 });
  visit.save({ columns: estimateColumns.map(({ key, width, pin }) => ({ key, pin, width: below.find((column) => column.key === key)?.width ?? width })) });
  const widths = visit.autoWidths(1199, 1440);
  assert.deepEqual(['unit', 'markup', 'tax'].map((key) => widths.get(key)), [78, 106, 50]);
  assert.deepEqual(['unit', 'markup', 'tax'].map((key) => visit.load()?.columns.find((column) => column.key === key)?.width), [56, 88, 44]);
});

test('optional columns give way before money, and automatic visibility does not save a view', () => {
  const columns: SheetColumn[] = [
    { key: 'name', title: 'Name', type: 'text', width: 280, minWidth: 280, grow: true },
    { key: 'amount', title: 'Amount', type: 'cents', width: 100, fitText: true },
    { key: 'note', title: 'Note', type: 'text', width: 160, drop: 1 },
    { key: 'status', title: 'Status', type: 'text', width: 100, coveredByHelper: true },
  ];
  const text = new Map([['amount', 132]]);
  assert.deepEqual([...fitColumns(columns, 500, [], 1440, text).hidden], ['note']);
  const beside = fitColumns(columns, 580, [{ key: 'amount', width: 101 }], 1440, text, true);
  assert.deepEqual([...beside.hidden], ['status']);
  assert.equal(beside.columns.find(({ key }) => key === 'amount')?.width, 132);

  const storage = new Map<string, string>();
  const open = () => createLayoutVisit(() => ({
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => void storage.set(key, value),
    removeItem: (key) => void storage.delete(key),
  }))('draws', 'wide', columns, 580, { main: 'name', side: 'amount', sideWidth: 112 });
  const visit = open();
  assert.equal(visit.autoSizing(400, 1440, text).visibility.get('note'), false);
  assert.equal(visit.changed(), false);
  assert.equal(visit.saveView(), false);
  const order = columns.map(({ key }) => ({ key }));
  visit.save({ columns: order.map((column) => column.key === 'note' ? { ...column, hidden: true } : column) });
  assert.equal(visit.autoSizing(700, 1920, text).visibility.get('note'), false);
  visit.save({ columns: order });
  assert.equal(visit.saveView(), true);
  assert.equal(open().autoSizing(400, 1440, text).visibility.get('note'), true);
});
