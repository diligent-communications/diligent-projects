import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const ownerItems = new URL('./owner-items.ts', import.meta.url).href;
// Synthetic Cedar's change saved four minutes after midnight UTC, a summer change saved at 07:30 UTC, and an unreadable time.
const saved = [
  { requestId: 'near-midnight', at: '2026-12-05T00:04:26.427Z' },
  { requestId: 'summer', at: '2026-07-01T07:30:00.000Z' },
  { requestId: 'unknown', at: 'not a time' },
];

/** Run `body` in a fresh Node process whose own calendar is `zone`, and return what it prints as JSON. */
function inZone(zone: string, body: string): unknown {
  const script = `import * as owner from ${JSON.stringify(ownerItems)};\nconst saved = ${JSON.stringify(saved)};\n${body}`;
  const run = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script],
    { env: { ...process.env, TZ: zone }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

const hostDays = (zone: string) => inZone(zone,
  'console.log(JSON.stringify(owner.ownerItemHostDays({ ownerItemAdjustments: saved })));') as Record<string, string>;

test('the host derives each owner-item change day on its own calendar, with the daylight-saving offset at that instant', () => {
  // Pacific: 2026-12-04 16:04 PST; 2026-07-01 00:30 PDT. A fixed -08:00 would give 2026-06-30 for the summer change.
  assert.deepEqual(hostDays('America/Los_Angeles'), { 'near-midnight': '2026-12-04', summer: '2026-07-01' });
  assert.deepEqual(hostDays('Pacific/Auckland'), { 'near-midnight': '2026-12-05', summer: '2026-07-01' });
  assert.deepEqual(hostDays('UTC'), { 'near-midnight': '2026-12-05', summer: '2026-07-01' });
});

test('every viewer shows the host day of the same saved instant, and an unknown time keeps its saved text', () => {
  const answer = { ok: true, result: { data: { ownerItemDays: hostDays('America/Los_Angeles') } } };
  const shown = (zone: string, read: unknown) => inZone(zone, `const days = owner.ownerItemDaysFromAnswer(${JSON.stringify(read)});
console.log(JSON.stringify({
  shown: saved.map(({ requestId, at }) => owner.changeLogDay(requestId, at, days)),
  viewerDay: new Date(saved[0].at).toLocaleDateString('en-CA'),
}));`) as { shown: string[]; viewerDay: string };
  const pacific = shown('America/Los_Angeles', answer);
  const auckland = shown('Pacific/Auckland', answer);
  assert.deepEqual(pacific.shown, ['2026-12-04', '2026-07-01', 'not a time']);
  assert.deepEqual(auckland.shown, pacific.shown, 'the Pacific host day reads the same in Auckland');
  assert.notEqual(auckland.viewerDay, pacific.viewerDay, 'the two viewers disagree on their own calendars, so the shown day is not the viewer’s');
  // A server that predates the host day, or no answer, keeps the saved text's date as before.
  for (const read of [{ ok: true, result: { data: {} } }, { ok: false }]) {
    assert.deepEqual(shown('Pacific/Auckland', read).shown, ['2026-12-05', '2026-07-01', 'not a time']);
  }
});

test('the owner-item change log renders the host day and keeps it out of the saved book', () => {
  const source = readFileSync(new URL('./OwnerItemAdjustment.tsx', import.meta.url), 'utf8');
  assert.match(source, /changeLogDay\(requestId, at, hostDays\)/);
  assert.doesNotMatch(source, /toLocale(Date)?String|displayDate/);
  const server = readFileSync(new URL('../../server/draws-operations.ts', import.meta.url), 'utf8');
  assert.match(server, /ownerItemDays: ownerItemHostDays\(record\.book\)/);
});
