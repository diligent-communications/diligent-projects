import assert from 'node:assert/strict';
import test from 'node:test';
import { applyScheduleEdit } from './engine.ts';
import { newTaskId, parseDateText, parseDuration, parseLag, parseTaskName, pickedDate, unpinEffect } from './sheet-input.ts';
import { defaultScheduleTemplateId, findScheduleTemplate, startFromTemplate } from './templates.ts';

const fresh = () => startFromTemplate(findScheduleTemplate(defaultScheduleTemplateId)!, 'SYN-JOB-1', '2027-03-01');

test('regression: date text commits only as a full date; blank, partial years and junk are refused', () => {
  assert.deepEqual(parseDateText('2027-03-25', 'Start'), { ok: true, value: '2027-03-25' });
  for (const text of ['', '   ', '0202-03-12', '0002-03-12', '2027-02-30', '2027-3-1', 'soon']) {
    const parsed = parseDateText(text, 'Job start');
    assert.equal(parsed.ok, false, text);
  }
  assert.match((parseDateText('', 'Job start') as { message: string }).message, /Job start needs a full date/);
  assert.equal(pickedDate('2200-01-01'), false);
  // The in-between values a browser reports while a person types 2027-03-25 over 2027-03-12 are themselves valid
  // dates, which is why the sheet commits only on Enter or leaving the field, never on each change.
  for (const between of ['2027-03-12', '2027-03-02']) assert.equal(pickedDate(between), true);
});

test('regression: blank or non-numeric lag is refused, never read as 0', () => {
  assert.equal(Number(''), 0, 'the trap this guards against');
  for (const text of ['', ' ', '-', '1.5', 'two']) assert.equal(parseLag(text).ok, false, JSON.stringify(text));
  assert.match((parseLag('') as { message: string }).message, /Lag is blank.*Nothing was changed/);
  assert.deepEqual(parseLag('-2'), { ok: true, value: -2 });
  assert.deepEqual(parseLag('0'), { ok: true, value: 0 });
});

test('regression: duration text 0, blank or fractional is refused on the field', () => {
  for (const text of ['0', '', '-1', '2.5']) assert.equal(parseDuration(text).ok, false, JSON.stringify(text));
  assert.deepEqual(parseDuration(' 4 '), { ok: true, value: 4 });
  assert.equal(parseTaskName('  ').ok, false);
  assert.deepEqual(parseTaskName(' Decks '), { ok: true, value: 'Decks' });
});

test('Unpin says what will move before it moves, and nothing when nothing moves', () => {
  let schedule = applyScheduleEdit(fresh(), { kind: 'setConfirmed', taskId: 'excavation', confirmed: true });
  // Pinning at the current date moves nothing and keeps the confirmation.
  const pinned = applyScheduleEdit(schedule, { kind: 'setScheduleMode', taskId: 'excavation', scheduleMode: 'pinned' });
  assert.equal(pinned.tasks.find((task) => task.taskId === 'excavation')!.confirmed, true);
  assert.equal(unpinEffect(pinned, 'excavation'), null);
  schedule = applyScheduleEdit(schedule, { kind: 'moveStart', taskId: 'excavation', start: '2027-03-12' });
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'excavation', confirmed: true });
  const effect = unpinEffect(schedule, 'excavation')!;
  assert.equal(effect.toStart, '2027-03-02');
  assert.equal(effect.text, 'Unpinning moves Excavation from Fri Mar 12 to Tue Mar 2 and makes it tentative.');
});

test('new task IDs are valid, readable and unique', () => {
  const schedule = fresh();
  assert.equal(newTaskId(schedule, 'Deck & stairs!'), 'deck-stairs');
  assert.equal(newTaskId(schedule, 'Excavation', () => 'ab12'), 'excavation-ab12');
  assert.equal(newTaskId(schedule, '!!!'), 'task');
});
