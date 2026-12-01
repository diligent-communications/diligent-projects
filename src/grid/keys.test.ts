import assert from 'node:assert/strict';
import test from 'node:test';
import { keyAction, moveTarget } from './keys.ts';

// A banded sheet: two bands, four lines and a totals row. Only Quantity and Note can change, and Note only on b.
const rows = ['band:1', 'line:a', 'line:b', 'band:2', 'line:c', 'line:d', 'total'];
const columns = ['item', 'quantity', 'unit', 'note'];
const editable: Record<string, string[]> = { 'line:a': ['quantity'], 'line:b': ['quantity', 'note'], 'line:c': ['quantity'], 'line:d': ['quantity'] };
const canEdit = (row: string, column: string) => (editable[row] ?? []).includes(column);

test('keys: Enter and Down go to the next cell you can change, Shift+Enter and Up back', () => {
  assert.equal(keyAction({ key: 'Enter', shiftKey: false }), 'down');
  assert.equal(keyAction({ key: 'Enter', shiftKey: true }), 'up');
  assert.equal(keyAction({ key: 'ArrowDown', shiftKey: false }), 'down');
  assert.equal(keyAction({ key: 'ArrowUp', shiftKey: false }), 'up');
  assert.equal(keyAction({ key: 'Tab', shiftKey: false }), 'next');
  assert.equal(keyAction({ key: 'Tab', shiftKey: true }), 'prev');
  assert.equal(keyAction({ key: 'Escape', shiftKey: false }), 'revert');
  assert.equal(keyAction({ key: 'ArrowLeft', shiftKey: false }), null, 'left and right move the caret in the text');
  assert.equal(keyAction({ key: 'ArrowRight', shiftKey: false }), null);
  assert.equal(keyAction({ key: '5', shiftKey: false }), null);
  assert.equal(keyAction({ key: 'Enter', shiftKey: false, ctrlKey: true }), null);
});

test('keys: down a column skips bands and stops at the last line, never the totals row', () => {
  const down = (row: string) => moveTarget(rows, columns, canEdit, { row, column: 'quantity' }, 'down');
  assert.deepEqual(down('line:a'), { row: 'line:b', column: 'quantity' });
  assert.deepEqual(down('line:b'), { row: 'line:c', column: 'quantity' }, 'across a band');
  assert.deepEqual(down('line:c'), { row: 'line:d', column: 'quantity' });
  assert.equal(down('line:d'), null, 'the last line keeps focus');
  assert.deepEqual(moveTarget(rows, columns, canEdit, { row: 'line:c', column: 'quantity' }, 'up'), { row: 'line:b', column: 'quantity' });
  assert.equal(moveTarget(rows, columns, canEdit, { row: 'line:a', column: 'quantity' }, 'up'), null);
  assert.deepEqual(moveTarget(rows, columns, canEdit, { row: 'line:a', column: 'note' }, 'down'), { row: 'line:b', column: 'note' });
  assert.equal(moveTarget(rows, columns, canEdit, { row: 'line:b', column: 'note' }, 'down'), null, 'no cell to change below in that column');
});

test('keys: Tab skips read-only cells and wraps at the row end; Shift+Tab goes back', () => {
  const tab = (row: string, column: string, move: 'next' | 'prev') => moveTarget(rows, columns, canEdit, { row, column }, move);
  assert.deepEqual(tab('line:a', 'quantity', 'next'), { row: 'line:b', column: 'quantity' }, 'Unit and Note on a cannot change; on to the next row');
  assert.deepEqual(tab('line:b', 'quantity', 'next'), { row: 'line:b', column: 'note' }, 'over Unit');
  assert.deepEqual(tab('line:b', 'note', 'next'), { row: 'line:c', column: 'quantity' }, 'over the band');
  assert.deepEqual(tab('line:b', 'note', 'prev'), { row: 'line:b', column: 'quantity' });
  assert.deepEqual(tab('line:c', 'quantity', 'prev'), { row: 'line:b', column: 'note' });
  assert.equal(tab('line:d', 'quantity', 'next'), null, 'the last cell lets Tab leave the sheet');
  assert.equal(tab('line:a', 'quantity', 'prev'), null);
  assert.equal(tab('gone', 'quantity', 'next'), null);
});
