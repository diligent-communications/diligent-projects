import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

test('the owner-item change log shows the local day of a timestamp saved in UTC', () => {
  // Saved at 00:04 UTC on Dec 5, which is the afternoon of Dec 4 on the US West Coast.
  const at = '2026-12-05T00:04:25.883Z';
  const dayIn = (timeZone: string) => {
    const run = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '--eval',
      `import { displayDate } from ${JSON.stringify(new URL('./display-date.ts', import.meta.url).href)}; process.stdout.write(displayDate(${JSON.stringify(at)}));`],
    { env: { ...process.env, TZ: timeZone }, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  assert.equal(dayIn('America/Los_Angeles'), '12/4/2026');
  assert.equal(dayIn('UTC'), '12/5/2026');
  assert.equal(dayIn('Pacific/Auckland'), '12/5/2026');
  const source = readFileSync(new URL('../draws/OwnerItemAdjustment.tsx', import.meta.url), 'utf8');
  assert.match(source, /<time dateTime=\{at\}>\{displayDate\(at\)\}<\/time>/);
  assert.doesNotMatch(source, /at\.slice\(0, 10\)/);
});
