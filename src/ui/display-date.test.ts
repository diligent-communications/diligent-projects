import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayDate } from './display-date.ts';

test('screen dates use the same date-only day in headers and panes', () => {
  assert.equal(displayDate('2026-10-05', 'header'), 'Mon Oct 5');
  assert.equal(displayDate('2026-10-05'), '10/5/2026');
  assert.equal(displayDate(null), '');
});
