import assert from 'node:assert/strict';
import test from 'node:test';
import { grownColumns } from '../grid/column-widths.ts';
import { applyScheduleEdit, needsConfirmation } from './engine.ts';
import { taskById } from './model.ts';
import { afterText, cellCommit, parseSheetDate, reselectAfterEdit, savedCellText, scheduleColumns, scheduleNarrow, schedulePhoneDetails, scheduleSheetRows, sheetDateText, taskIdOfKey, taskKey, typedOver, type TypedCell } from './schedule-sheet.ts';
import { defaultScheduleTemplateId, findScheduleTemplate, startFromTemplate } from './templates.ts';

const fresh = () => startFromTemplate(findScheduleTemplate(defaultScheduleTemplateId)!, 'SYN-JOB-1', '2027-03-01');

test('the eight columns keep their order and fit at 1280 px when the helper overlays the sheet', () => {
  assert.deepEqual(scheduleColumns.map((column) => column.title), ['Confirmed', 'Task', 'Contractor', 'Start', 'Days', 'Finish', 'After', 'Done']);
  const total = scheduleColumns.reduce((sum, column) => sum + column.width, 0);
  assert.ok(total <= 1039, `columns take ${total} px`);
  assert.ok(scheduleColumns.find((column) => column.key === 'task')!.width >= 280, 'Task has the desktop name floor');
  assert.equal(scheduleColumns.find((column) => column.key === 'task')!.grow, true, 'Task takes spare room');
  for (const [room, task, contact, after] of [[1681, 556, 495, 240], [1201, 354, 294, 163]] as const) {
    const widths = new Map(grownColumns(scheduleColumns, room).map(({ key, width }) => [key, width]));
    assert.deepEqual([widths.get('task'), widths.get('contact'), widths.get('after')], [task, contact, after]);
  }
  assert.ok(scheduleColumns.every((column) => column.sortable === false), 'a banded sheet keeps the document order');
  assert.equal(scheduleColumns[0]!.key, 'confirm', 'Confirmed stays the first column');
  assert.deepEqual([scheduleNarrow.main, scheduleNarrow.side], ['task', 'confirm'], 'on a phone the confirm toggle is on the right');
});

test('phone schedule gives the contractor first claim on the second line in every state', () => {
  assert.deepEqual(scheduleNarrow, { main: 'task', side: 'confirm', sideWidth: 64 });
  const contractor = 'ABCDEFGHIJKLMNOPQRSTUVWX';
  const task = { ...fresh().tasks[0]!, assignedContact: contractor, start: '2027-03-01' as const };
  for (const [confirmed, complete, label] of [
    [false, false, 'Tentative'],
    [true, false, 'Confirmed'],
    [true, true, 'Done'],
  ] as const) {
    assert.deepEqual(schedulePhoneDetails({ ...task, confirmed, complete }), [contractor, '3/1/2027', label]);
  }
});

test('rows: a dark band per phase, then its tasks in order; a finished task reads as done; no row is tinted', () => {
  let schedule = fresh();
  const first = schedule.tasks[0]!;
  schedule = applyScheduleEdit(schedule, { kind: 'setComplete', taskId: first.taskId, complete: true });
  const rows = scheduleSheetRows(schedule);
  assert.equal(rows[0]!.kind, 'band');
  assert.equal(rows[0]!.className, 'row-band-category');
  assert.equal(rows.filter((row) => row.kind === 'band').length, schedule.phases.length);
  assert.deepEqual(rows.filter((row) => row.kind === 'task').map((row) => row.key), schedule.tasks.map((task) => taskKey(task.taskId)));
  const done = rows.find((row) => row.key === taskKey(first.taskId))!;
  assert.match(done.className, /\bis-done\b/);
  assert.ok(rows.every((row) => !/\btone-/.test(row.className)), 'Schedule rows are not tinted');
  assert.equal(taskIdOfKey(taskKey('framing')), 'framing');
  assert.equal(taskIdOfKey('band:shell'), null);
});

test('the Needs confirmation filter drops tasks and the bands left empty', () => {
  const schedule = fresh();
  const pending = new Set(needsConfirmation(schedule).map((task) => task.taskId));
  const confirmed = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: schedule.tasks[0]!.taskId, confirmed: true });
  const left = new Set(needsConfirmation(confirmed).map((task) => task.taskId));
  const rows = scheduleSheetRows(confirmed, (task) => left.has(task.taskId));
  assert.equal(rows.filter((row) => row.kind === 'task').length, pending.size - 1);
  for (const [index, row] of rows.entries()) {
    if (row.kind === 'band') assert.equal(rows[index + 1]?.kind, 'task', `${row.key} has a task under it`);
  }
});

test('the planner keeps phase order and saved task order after filtering', () => {
  const schedule = fresh();
  schedule.tasks.reverse();
  const included = new Set(['site-layout', 'excavation', 'flooring']);
  const rows = scheduleSheetRows(schedule, (task) => included.has(task.taskId));
  assert.deepEqual(rows.map(({ key }) => key), [
    'band:site', 'task:excavation', 'task:site-layout', 'band:finish', 'task:flooring',
  ]);
});

test('After shows words: the task it follows with its lag, the job start, or the date it is pinned to', () => {
  let schedule = fresh();
  const [a, b] = schedule.tasks;
  assert.equal(afterText(schedule, a!), 'Job start');
  schedule = applyScheduleEdit(schedule, { kind: 'link', taskId: b!.taskId, predecessorId: a!.taskId, lagDays: 2, scheduleMode: 'dependency' });
  assert.equal(afterText(schedule, taskById(schedule, b!.taskId)), `After ${a!.name} +2d`);
  schedule = applyScheduleEdit(schedule, { kind: 'moveStart', taskId: b!.taskId, start: '2027-04-05' });
  assert.equal(afterText(schedule, taskById(schedule, b!.taskId)), 'Pinned 4/5/2027');
});

test('dates are typed as month/day/4-digit year or year-month-day; blank and half-typed dates are refused', () => {
  assert.equal(sheetDateText('2027-03-05'), '3/5/2027');
  assert.equal(sheetDateText(null), '');
  assert.deepEqual(parseSheetDate('3/5/2027', 'Start'), { ok: true, value: '2027-03-05' });
  assert.deepEqual(parseSheetDate(' 2027-03-05 ', 'Start'), { ok: true, value: '2027-03-05' });
  for (const text of ['', '3/5', '3/5/27', '2/30/2027', '13/1/2027', '2027-3-5', 'soon', '3/5/0027']) {
    assert.equal(parseSheetDate(text, 'Start').ok, false, JSON.stringify(text));
  }
  assert.match((parseSheetDate('', 'Finish') as { message: string }).message, /^Finish needs a full date/);
});

test('a typed cell commits one edit, nothing for the saved value again, or a refusal for its own row', () => {
  const schedule = fresh();
  const task = schedule.tasks[0]!;
  for (const column of ['task', 'contact', 'start', 'days', 'finish'] as const) {
    assert.deepEqual(cellCommit(task, column, savedCellText(task, column)), { kind: 'none' }, `${column}: the saved value changes nothing`);
  }
  // The same start in the other spelling changes nothing too: a moved Start would pin the task.
  assert.deepEqual(cellCommit(task, 'start', task.start!), { kind: 'none' });
  assert.deepEqual(cellCommit(task, 'start', '3/8/2027'), { kind: 'edit', edit: { kind: 'moveStart', taskId: task.taskId, start: '2027-03-08' } });
  assert.deepEqual(cellCommit(task, 'days', ' 4 '), { kind: 'edit', edit: { kind: 'setDuration', taskId: task.taskId, durationDays: 4 } });
  assert.deepEqual(cellCommit(task, 'contact', ' Sample Framing '), { kind: 'edit', edit: { kind: 'assign', taskId: task.taskId, assignedContact: 'Sample Framing' } });
  assert.deepEqual(cellCommit(task, 'task', 'Layout'), { kind: 'edit', edit: { kind: 'rename', taskId: task.taskId, name: 'Layout' } });
  assert.equal(cellCommit(task, 'days', '').kind, 'refused', 'blank days is refused, never 0');
  assert.equal(cellCommit(task, 'days', '0').kind, 'refused');
  assert.equal(cellCommit(task, 'task', '  ').kind, 'refused');
  assert.equal(cellCommit(task, 'finish', '3/8').kind, 'refused');
});

test('the phone Start quick edit moves Start and recalculates Finish from the current duration', () => {
  let schedule = fresh();
  const task = schedule.tasks.find((one) => one.durationDays > 1)!;
  const commit = cellCommit(task, 'start', '3/15/2027');
  assert.equal(commit.kind, 'edit');
  schedule = applyScheduleEdit(schedule, (commit as { edit: Parameters<typeof applyScheduleEdit>[1] }).edit);
  const moved = taskById(schedule, task.taskId);
  assert.equal(moved.start, '2027-03-15');
  assert.equal(moved.durationDays, task.durationDays);
  assert.equal(savedCellText(moved, 'finish'), sheetDateText(moved.finish));
  assert.notEqual(moved.finish, task.finish);
});

test('regression: a blank date cell that is left changes nothing and shows the saved or calculated date again', () => {
  const undated = startFromTemplate(findScheduleTemplate(defaultScheduleTemplateId)!, 'SYN-JOB-1', null);
  const task = undated.tasks[0]!;
  assert.equal(task.start, null);
  // Leaving an undated task's blank Start or Finish (Tab, Enter, an arrow or a click away) is not a refusal.
  assert.deepEqual(cellCommit(task, 'start', ''), { kind: 'none' });
  assert.deepEqual(cellCommit(task, 'finish', '  '), { kind: 'none' });
  // On a dated task, a date cleared and left falls back to the date it had, as Escape does.
  const dated = fresh().tasks[0]!;
  assert.deepEqual(cellCommit(dated, 'start', ''), { kind: 'none' });
  assert.deepEqual(cellCommit(dated, 'finish', ''), { kind: 'none' });
});

test('regression: typed or refused text is shown only over the value it was typed over, so a new date shows', () => {
  const undated = startFromTemplate(findScheduleTemplate(defaultScheduleTemplateId)!, 'SYN-JOB-1', null);
  const task = undated.tasks[0]!;
  const refused: TypedCell = { text: '3/5', error: 'Start is not a full date.', saved: savedCellText(task, 'start') };
  assert.equal(typedOver(refused, savedCellText(task, 'start')), refused, 'kept while the task still has no date');
  // The job start is set: the task now has a date, and the cell shows it, not the old text or its refusal.
  const dated = applyScheduleEdit(undated, { kind: 'setAnchor', anchorDate: '2027-03-01' });
  const now = savedCellText(taskById(dated, task.taskId), 'start');
  assert.equal(now, '3/1/2027');
  assert.equal(typedOver(refused, now), undefined);
  assert.equal(typedOver(undefined, now), undefined);
});

test('regression: after an edit, the cell the keyboard moved into has its whole text selected again', () => {
  const cell = (inSchedule: boolean) => {
    const box = { selected: 0, matches: (selector: string) => inSchedule && selector.includes('[data-sheet="schedule"]') && selector.includes('[data-cell-input]'), select: () => { box.selected += 1; } };
    return box;
  };
  const from = cell(true);
  const into = cell(true);
  assert.equal(reselectAfterEdit(into, from), true);
  assert.equal(into.selected, 1, 'typing then replaces the moved date');
  assert.equal(reselectAfterEdit(from, from), false, 'no move: the committed cell is left alone');
  assert.equal(reselectAfterEdit(cell(false), from), false, 'focus outside the Schedule sheet is left alone');
  assert.equal(reselectAfterEdit(null, from), false);
});
