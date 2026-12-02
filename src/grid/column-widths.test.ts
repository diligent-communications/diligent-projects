import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateColumns } from '../ui/estimate-sheet.ts';
import { grownColumns } from './column-widths.ts';
import { createLayoutVisit, type SheetColumn } from './layout.ts';

test('Estimate fills the available room, then gives Unit, Lines and Helper before scrolling at the floors', () => {
  for (const [room, item, unit, lines, helper] of [
    [1681, 881, 80, 48, 96], [1361, 561, 80, 48, 96], [1201, 401, 80, 48, 96],
    [1058, 280, 58, 48, 96], [1054, 280, 56, 46, 96], [1039, 280, 56, 44, 83], [881, 280, 56, 44, 80],
  ]) {
    const sized = grownColumns(estimateColumns, room!);
    const widths = new Map(sized.map(({ key, width }) => [key, width]));
    assert.deepEqual(['item', 'unit', 'lines', 'helper'].map((key) => widths.get(key)), [item, unit, lines, helper], `${room} px`);
    assert.ok(sized.every((column) => column.width >= (column.minWidth ?? 0)));
    for (const key of ['unitCost', 'cost', 'charge']) assert.equal(widths.get(key), 108);
    assert.equal(sized.reduce((sum, column) => sum + column.width, 0), Math.max(1036, room!));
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
  assert.equal(widths.get('unit'), 56);
  visit.save({ columns: estimateColumns.map(({ key, width, pin }) => ({ key, width: widths.get(key) ?? width, pin })) });
  assert.equal(visit.changed(), false);
  assert.equal(visit.load()?.columns.find(({ key }) => key === 'unit')?.width, undefined);
  assert.equal(visit.autoWidths(1199, 1440).get('unit'), 80);
  assert.equal(visit.autoWidths(1199, 1440).get('item'), 399);
});
