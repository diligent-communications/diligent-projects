import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { displayDate } from './display-date.ts';

test('screen dates use the same date-only day in headers and panes', () => {
  assert.equal(displayDate('2026-10-05', 'header'), 'Mon Oct 5');
  assert.equal(displayDate('2026-10-05'), '10/5/2026');
  assert.equal(displayDate(null), '');
});

test('the change order pane, Schedule sheet and Schedule header use the screen formatter', () => {
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  assert.match(source('../draws/ChangeOrderPane.tsx'), /displayDate\(order\.approval\?\.approvedOn\)/);
  assert.match(source('../schedule/schedule-sheet.ts'), /return displayDate\(date\);/);
  assert.match(source('../schedule/ScheduleScreen.tsx'), /Start \$\{displayDate\(schedule\.anchorDate, 'header'\)\}/);
  assert.match(source('../schedule/ScheduleScreen.tsx'), /Finish \{displayDate\(summary\.projectedFinish, 'header'\)\}/);
});
