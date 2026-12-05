import assert from 'node:assert/strict';
import test from 'node:test';
import { calendarMonth, dayPreview, entriesOn, initialCalendarMonth, sameDayInMonth, shiftMonth, weekdayCalendarMonth, type CalendarEntry } from './calendar.ts';
import {
  applyScheduleEdit,
  dependencyText,
  findCycle,
  needsConfirmation,
  predecessorOptionLabel,
  recalculate,
  scheduleSummary,
  taskMoves,
} from './engine.ts';
import {
  addWorkdays,
  dayOfWeek,
  documentProblem,
  durationBetween,
  finishFor,
  isIsoDate,
  localToday,
  ScheduleError,
  taskById,
  type ScheduleDocument,
} from './model.ts';
import { defaultScheduleTemplateId, findScheduleTemplate, scheduleTemplates, startFromTemplate } from './templates.ts';

const template = findScheduleTemplate(defaultScheduleTemplateId)!;

/** Mon 2027-03-01 anchor. */
function fresh(anchor: string | null = '2027-03-01'): ScheduleDocument {
  return startFromTemplate(template, 'SYN-JOB-1', anchor);
}

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof ScheduleError) return error.code;
    throw error;
  }
  assert.fail('expected a ScheduleError');
}

test('dates are real calendar dates and weekday math never drifts', () => {
  assert.equal(isIsoDate('2028-02-29'), true);
  assert.equal(isIsoDate('2027-02-29'), false);
  assert.equal(isIsoDate('2027-13-01'), false);
  assert.equal(isIsoDate('2027-3-1'), false);
  assert.equal(dayOfWeek('2027-03-01'), 1);
  assert.equal(dayOfWeek('1970-01-01'), 4);
  assert.equal(dayOfWeek('1969-12-28'), 0);
  assert.equal(addWorkdays('2027-03-05', 1), '2027-03-08');
  assert.equal(addWorkdays('2027-03-08', -1), '2027-03-05');
  assert.equal(addWorkdays('2027-03-06', 0), '2027-03-06');
  assert.equal(finishFor('2027-03-05', 2), '2027-03-08');
  assert.equal(finishFor('2027-12-31', 2), '2028-01-03');
  assert.equal(finishFor('2028-02-28', 2), '2028-02-29');
  assert.equal(durationBetween('2027-03-05', '2027-03-08'), 2);
  assert.equal(durationBetween('2027-03-06', '2027-03-08'), 2);
  // Across a US daylight saving change (2027-03-14) the count is unchanged.
  assert.equal(finishFor('2027-03-12', 2), '2027-03-15');
});

test('device-local Today uses the local calendar, not UTC', () => {
  assert.equal(localToday(new Date(2027, 11, 31, 23, 59)), '2027-12-31');
  assert.equal(localToday(new Date(2028, 0, 1, 0, 1)), '2028-01-01');
  assert.equal(localToday(new Date(2028, 1, 29, 12)), '2028-02-29');
});

test('starting from a template copies it and never changes the template', () => {
  const before = JSON.stringify(scheduleTemplates);
  const schedule = fresh();
  assert.equal(scheduleTemplates.length, 1);
  assert.throws(() => {
    (template.phases[0]!.tasks[0] as { name: string }).name = 'changed';
  }, TypeError);
  const edited = applyScheduleEdit(schedule, { kind: 'rename', taskId: 'site-layout', name: 'Survey stakes' });
  applyScheduleEdit(edited, { kind: 'setDuration', taskId: 'framing', durationDays: 20 });
  assert.equal(JSON.stringify(scheduleTemplates), before);
  assert.equal(taskById(schedule, 'site-layout').name, 'Site layout and stakes');
  assert.equal(documentProblem('SYN-JOB-1', schedule), null);
  for (const task of schedule.tasks) {
    assert.equal(task.confirmed, false);
    assert.equal(task.assignedContact, '');
    assert.equal(task.scheduleMode, 'dependency');
  }
  // Two jobs from one template are independent.
  const other = startFromTemplate(template, 'SYN-JOB-2', '2027-06-07');
  assert.notEqual(taskById(other, 'site-layout').start, taskById(schedule, 'site-layout').start);
});

test('anchor date drives the chain over workdays, with lag and overlap', () => {
  const schedule = fresh('2027-03-06'); // Saturday anchor rolls to Monday.
  const task = (id: string) => taskById(schedule, id);
  assert.equal(task('site-layout').start, '2027-03-08');
  assert.equal(task('site-layout').finish, '2027-03-08');
  assert.equal(task('excavation').start, '2027-03-09');
  assert.equal(task('excavation').finish, '2027-03-10');
  // Slab follows foundation with +2 lag.
  assert.equal(task('foundation').finish, '2027-03-17');
  assert.equal(task('slab').start, '2027-03-22');
  // Windows overlap framing by one day (lag -1): they start on framing's finish day.
  assert.equal(task('windows').start, task('framing').finish);
  const undated = fresh(null);
  assert.ok(undated.tasks.every((item) => item.start === null && item.finish === null));
  const anchored = applyScheduleEdit(undated, { kind: 'setAnchor', anchorDate: '2027-03-01' });
  assert.equal(taskById(anchored, 'site-layout').start, '2027-03-01');
});

test('moving a confirmed task keeps its contractor and makes it tentative, with weekday rollover', () => {
  let schedule = fresh();
  schedule = applyScheduleEdit(schedule, { kind: 'assign', taskId: 'excavation', assignedContact: 'Sample Excavating Co' });
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'excavation', confirmed: true });
  assert.equal(taskById(schedule, 'excavation').durationDays, 2);
  const moved = applyScheduleEdit(schedule, { kind: 'moveStart', taskId: 'excavation', start: '2027-03-12' }); // Friday
  const task = taskById(moved, 'excavation');
  assert.equal(task.start, '2027-03-12');
  assert.equal(task.finish, '2027-03-15'); // following Monday
  assert.equal(task.assignedContact, 'Sample Excavating Co');
  assert.equal(task.confirmed, false);
  assert.equal(task.scheduleMode, 'pinned');
  assert.equal(task.pinnedStart, '2027-03-12');
  // The original is untouched.
  assert.equal(taskById(schedule, 'excavation').confirmed, true);
  const moves = taskMoves(schedule, moved);
  assert.deepEqual(moves.find((move) => move.taskId === 'excavation'), {
    taskId: 'excavation',
    fromStart: '2027-03-02',
    toStart: '2027-03-12',
    fromFinish: '2027-03-03',
    toFinish: '2027-03-15',
    madeTentative: true,
  });
  // Re-confirming the new date works.
  const reconfirmed = applyScheduleEdit(moved, { kind: 'setConfirmed', taskId: 'excavation', confirmed: true });
  assert.equal(taskById(reconfirmed, 'excavation').confirmed, true);
});

test('a downstream shift also makes confirmed tasks tentative; unmoved confirmed tasks stay confirmed', () => {
  let schedule = fresh();
  for (const taskId of ['site-layout', 'footings', 'foundation']) {
    schedule = applyScheduleEdit(schedule, { kind: 'assign', taskId, assignedContact: `Sample ${taskId} crew` });
    schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId, confirmed: true });
  }
  const shifted = applyScheduleEdit(schedule, { kind: 'setDuration', taskId: 'excavation', durationDays: 4 });
  assert.equal(taskById(shifted, 'site-layout').confirmed, true);
  // Excavation's own start did not move.
  assert.equal(taskById(shifted, 'excavation').start, taskById(schedule, 'excavation').start);
  for (const taskId of ['footings', 'foundation']) {
    assert.equal(taskById(shifted, taskId).confirmed, false, taskId);
    assert.equal(taskById(shifted, taskId).assignedContact, `Sample ${taskId} crew`);
  }
  assert.deepEqual(needsConfirmation(shifted).slice(0, 3).map((task) => task.taskId), ['excavation', 'footings', 'foundation']);
});

test('phone Start edit recalculates finish from duration; duration and finish stay editable', () => {
  let schedule = fresh();
  schedule = applyScheduleEdit(schedule, { kind: 'moveStart', taskId: 'framing', start: '2027-04-05' });
  assert.equal(taskById(schedule, 'framing').finish, '2027-04-14'); // 8 workdays
  schedule = applyScheduleEdit(schedule, { kind: 'setFinish', taskId: 'framing', finish: '2027-04-19' });
  assert.equal(taskById(schedule, 'framing').durationDays, 11);
  assert.equal(taskById(schedule, 'framing').start, '2027-04-05');
  schedule = applyScheduleEdit(schedule, { kind: 'setDuration', taskId: 'framing', durationDays: 5 });
  assert.equal(taskById(schedule, 'framing').finish, '2027-04-09');
  assert.equal(refusal(() => applyScheduleEdit(schedule, { kind: 'setFinish', taskId: 'framing', finish: '2027-04-02' })), 'finish_before_start');
  assert.equal(refusal(() => applyScheduleEdit(schedule, { kind: 'setDuration', taskId: 'framing', durationDays: 0 })), 'invalid_duration');
  assert.equal(refusal(() => applyScheduleEdit(schedule, { kind: 'moveStart', taskId: 'framing', start: '2027-02-30' })), 'invalid_date');
});

test('pinned tasks hold their date; a link edit with dependency mode returns them to dependency-driven', () => {
  let schedule = fresh();
  schedule = applyScheduleEdit(schedule, { kind: 'moveStart', taskId: 'roofing', start: '2027-05-03' });
  const pinnedStart = taskById(schedule, 'roofing').start;
  // An upstream change does not move a pinned task.
  const upstream = applyScheduleEdit(schedule, { kind: 'setDuration', taskId: 'framing', durationDays: 12 });
  assert.equal(taskById(upstream, 'roofing').start, pinnedStart);
  // Editing lag with mode dependency releases the pin.
  const relinked = applyScheduleEdit(upstream, { kind: 'link', taskId: 'roofing', predecessorId: 'framing', lagDays: 1, scheduleMode: 'dependency' });
  const roofing = taskById(relinked, 'roofing');
  assert.equal(roofing.scheduleMode, 'dependency');
  assert.equal(roofing.pinnedStart, null);
  assert.equal(roofing.start, addWorkdays(taskById(relinked, 'framing').finish!, 2));
  // Editing the predecessor with mode pinned keeps the firm date.
  const kept = applyScheduleEdit(schedule, { kind: 'link', taskId: 'roofing', predecessorId: 'slab', lagDays: 0, scheduleMode: 'pinned' });
  assert.equal(taskById(kept, 'roofing').scheduleMode, 'pinned');
  assert.equal(taskById(kept, 'roofing').start, pinnedStart);
  assert.equal(taskById(kept, 'roofing').predecessorId, 'slab');
  // Releasing and pinning by mode.
  const released = applyScheduleEdit(schedule, { kind: 'setScheduleMode', taskId: 'roofing', scheduleMode: 'dependency' });
  assert.equal(taskById(released, 'roofing').start, addWorkdays(taskById(released, 'framing').finish!, 1));
  const repinned = applyScheduleEdit(released, { kind: 'setScheduleMode', taskId: 'roofing', scheduleMode: 'pinned' });
  assert.equal(taskById(repinned, 'roofing').pinnedStart, taskById(released, 'roofing').start);
  assert.equal(refusal(() => applyScheduleEdit(fresh(null), { kind: 'setScheduleMode', taskId: 'roofing', scheduleMode: 'pinned' })), 'task_undated');
});

test('circular dependencies are refused without changing anything', () => {
  const schedule = fresh();
  const snapshot = JSON.stringify(schedule);
  assert.equal(refusal(() => applyScheduleEdit(schedule, { kind: 'link', taskId: 'site-layout', predecessorId: 'footings', lagDays: 0, scheduleMode: 'dependency' })), 'dependency_cycle');
  try {
    applyScheduleEdit(schedule, { kind: 'link', taskId: 'site-layout', predecessorId: 'footings', lagDays: 0, scheduleMode: 'dependency' });
  } catch (error) {
    assert.deepEqual((error as ScheduleError).details?.cycle, ['site-layout', 'footings', 'excavation']);
  }
  assert.equal(refusal(() => applyScheduleEdit(schedule, { kind: 'link', taskId: 'slab', predecessorId: 'slab', lagDays: 0, scheduleMode: 'dependency' })), 'self_predecessor');
  assert.equal(refusal(() => applyScheduleEdit(schedule, { kind: 'link', taskId: 'slab', predecessorId: 'nope', lagDays: 0, scheduleMode: 'dependency' })), 'unknown_predecessor');
  assert.equal(JSON.stringify(schedule), snapshot);
  assert.equal(findCycle([{ taskId: 'a', predecessorId: 'b' }, { taskId: 'b', predecessorId: 'a' }])?.length, 2);
  assert.equal(findCycle(schedule.tasks), null);
});

test('add and remove tasks keep phase order and refuse orphaning successors', () => {
  let schedule = fresh();
  schedule = applyScheduleEdit(schedule, {
    kind: 'addTask',
    task: { taskId: 'gutters', phaseId: 'framing', name: 'Gutters', durationDays: 1, predecessorId: 'roofing', lagDays: 0 },
  });
  const ids = schedule.tasks.map((task) => task.taskId);
  assert.equal(ids.indexOf('gutters'), ids.indexOf('windows') + 1);
  assert.equal(taskById(schedule, 'gutters').start, addWorkdays(taskById(schedule, 'roofing').finish!, 1));
  assert.equal(refusal(() => applyScheduleEdit(schedule, { kind: 'removeTask', taskId: 'roofing' })), 'task_has_successors');
  assert.equal(refusal(() => applyScheduleEdit(schedule, { kind: 'addTask', task: { taskId: 'gutters', phaseId: 'framing', name: 'x', durationDays: 1, predecessorId: null, lagDays: 0 } })), 'task_exists');
  schedule = applyScheduleEdit(schedule, { kind: 'removeTask', taskId: 'gutters' });
  assert.equal(schedule.tasks.some((task) => task.taskId === 'gutters'), false);
});

test('confirmation, contractor and completion are independent', () => {
  let schedule = fresh();
  schedule = applyScheduleEdit(schedule, { kind: 'setComplete', taskId: 'site-layout', complete: true });
  assert.equal(taskById(schedule, 'site-layout').confirmed, false);
  schedule = applyScheduleEdit(schedule, { kind: 'assign', taskId: 'site-layout', assignedContact: '  Sample Survey  ' });
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'site-layout', confirmed: true });
  // Assigning the same contractor again keeps the confirmation.
  schedule = applyScheduleEdit(schedule, { kind: 'assign', taskId: 'site-layout', assignedContact: 'Sample Survey ' });
  const task = taskById(schedule, 'site-layout');
  assert.deepEqual([task.complete, task.confirmed, task.assignedContact], [true, true, 'Sample Survey']);
  assert.equal(refusal(() => applyScheduleEdit(fresh(null), { kind: 'setConfirmed', taskId: 'site-layout', confirmed: true })), 'task_undated');
  const summary = scheduleSummary(schedule);
  assert.equal(summary.confirmed, 1);
  assert.equal(summary.complete, 1);
  assert.equal(summary.taskCount, schedule.tasks.length);
});

/** Assign, confirm and mark a task done. */
function finish(schedule: ScheduleDocument, taskId: string): ScheduleDocument {
  let next = applyScheduleEdit(schedule, { kind: 'assign', taskId, assignedContact: `Sample ${taskId} crew` });
  next = applyScheduleEdit(next, { kind: 'setConfirmed', taskId, confirmed: true });
  return applyScheduleEdit(next, { kind: 'setComplete', taskId, complete: true });
}

function datesAndConfirmation(schedule: ScheduleDocument, taskId: string) {
  const task = taskById(schedule, taskId);
  return [task.start, task.finish, task.confirmed, task.confirmedForStart, task.assignedContact];
}

test('a finished task stays put when an earlier task is moved directly; later open work schedules from its dates', () => {
  // Mon 2027-03-01 anchor: site-layout 03-01, excavation 03-02..03-03, footings 03-04..03-05.
  const schedule = finish(fresh(), 'excavation');
  const before = datesAndConfirmation(schedule, 'excavation');
  assert.deepEqual(before, ['2027-03-02', '2027-03-03', true, '2027-03-02', 'Sample excavation crew']);

  const moved = applyScheduleEdit(schedule, { kind: 'moveStart', taskId: 'site-layout', start: '2027-03-15' });
  assert.equal(taskById(moved, 'site-layout').start, '2027-03-15');
  assert.deepEqual(datesAndConfirmation(moved, 'excavation'), before);
  assert.equal(taskMoves(schedule, moved).some((move) => move.taskId === 'excavation'), false);
  // The open successor follows the finished task's actual finish, not the moved upstream task.
  assert.equal(taskById(moved, 'footings').start, '2027-03-04');

  // Open work after the finished task still recalculates: a lag on footings counts from excavation's actual finish.
  const lagged = applyScheduleEdit(moved, { kind: 'link', taskId: 'footings', lagDays: 2, scheduleMode: 'dependency' });
  assert.equal(taskById(lagged, 'footings').start, '2027-03-08');
  assert.equal(taskById(lagged, 'foundation').start, '2027-03-10');
  assert.deepEqual(datesAndConfirmation(lagged, 'excavation'), before);

  // An upstream duration change does not move it either.
  const longer = applyScheduleEdit(schedule, { kind: 'setDuration', taskId: 'site-layout', durationDays: 5 });
  assert.deepEqual(datesAndConfirmation(longer, 'excavation'), before);
});

test('a finished task keeps its dates and confirmation when its own predecessor or lag changes', () => {
  const schedule = finish(fresh(), 'footings');
  const before = datesAndConfirmation(schedule, 'footings');
  const lagged = applyScheduleEdit(schedule, { kind: 'link', taskId: 'footings', lagDays: 4, scheduleMode: 'dependency' });
  assert.deepEqual(datesAndConfirmation(lagged, 'footings'), before);
  assert.equal(taskById(lagged, 'footings').lagDays, 4);
  const relinked = applyScheduleEdit(schedule, { kind: 'link', taskId: 'footings', predecessorId: 'site-layout', lagDays: 0, scheduleMode: 'dependency' });
  assert.deepEqual(datesAndConfirmation(relinked, 'footings'), before);
  assert.equal(taskById(relinked, 'footings').predecessorId, 'site-layout');
  // Releasing a pin on a finished task does not move it.
  const pinned = finish(applyScheduleEdit(fresh(), { kind: 'moveStart', taskId: 'footings', start: '2027-03-10' }), 'footings');
  const released = applyScheduleEdit(pinned, { kind: 'setScheduleMode', taskId: 'footings', scheduleMode: 'dependency' });
  assert.deepEqual(datesAndConfirmation(released, 'footings'), datesAndConfirmation(pinned, 'footings'));
});

test('a finished task keeps its dates and confirmation when the job start changes or is cleared', () => {
  const schedule = finish(fresh(), 'site-layout');
  const before = datesAndConfirmation(schedule, 'site-layout');
  const later = applyScheduleEdit(schedule, { kind: 'setAnchor', anchorDate: '2027-03-22' });
  assert.deepEqual(datesAndConfirmation(later, 'site-layout'), before);
  assert.equal(taskById(later, 'excavation').start, '2027-03-02');
  const cleared = applyScheduleEdit(schedule, { kind: 'setAnchor', anchorDate: null });
  assert.deepEqual(datesAndConfirmation(cleared, 'site-layout'), before);
  assert.equal(taskById(cleared, 'excavation').start, '2027-03-02');
});

test('reopening a finished task returns it to dependency-driven scheduling; its own date edits still apply', () => {
  const schedule = applyScheduleEdit(finish(fresh(), 'excavation'), { kind: 'moveStart', taskId: 'site-layout', start: '2027-03-15' });
  const reopened = applyScheduleEdit(schedule, { kind: 'setComplete', taskId: 'excavation', complete: false });
  const task = taskById(reopened, 'excavation');
  assert.deepEqual([task.start, task.finish, task.confirmed, task.assignedContact], ['2027-03-16', '2027-03-17', false, 'Sample excavation crew']);
  assert.equal(taskById(reopened, 'footings').start, '2027-03-18');
  assert.equal(taskMoves(schedule, reopened).find((move) => move.taskId === 'excavation')!.madeTentative, true);

  // Correcting a finished task's own dates is a direct edit and applies, like any move.
  const corrected = applyScheduleEdit(schedule, { kind: 'moveStart', taskId: 'excavation', start: '2027-03-04' });
  assert.deepEqual(
    [taskById(corrected, 'excavation').start, taskById(corrected, 'excavation').finish, taskById(corrected, 'excavation').confirmed],
    ['2027-03-04', '2027-03-05', false],
  );
  const longer = applyScheduleEdit(schedule, { kind: 'setDuration', taskId: 'excavation', durationDays: 3 });
  assert.deepEqual([taskById(longer, 'excavation').start, taskById(longer, 'excavation').finish], ['2027-03-02', '2027-03-04']);
  assert.equal(taskById(longer, 'footings').start, '2027-03-05');
});

test('predecessor labels keep at least 64 characters visible', () => {
  const long = 'Install the second-floor engineered floor system and sheathing at the north wing addition';
  const label = predecessorOptionLabel({ taskId: 'x', name: long });
  assert.ok(label.length >= 64);
  assert.ok(long.startsWith(label.slice(0, 64)));
  assert.equal(predecessorOptionLabel({ taskId: 'x', name: 'Short' }), 'Short');
  const schedule = applyScheduleEdit(fresh(), { kind: 'rename', taskId: 'framing', name: long.slice(0, 72) });
  assert.ok(dependencyText(schedule, taskById(schedule, 'roofing')).includes(long.slice(0, 72)));
});

test('calendar months are complete Monday-to-Sunday rows and browsing writes nothing', () => {
  const schedule = applyScheduleEdit(fresh(), { kind: 'setConfirmed', taskId: 'site-layout', confirmed: true });
  const before = JSON.stringify(schedule);
  const march = calendarMonth(schedule, '2027-03', '2027-03-02');
  assert.equal(march.label, 'March 2027');
  for (const week of march.weeks) {
    assert.equal(week.length, 7);
    assert.equal(dayOfWeek(week[0]!.date), 1);
    assert.equal(dayOfWeek(week[6]!.date), 0);
  }
  assert.equal(march.weeks[0]![0]!.date, '2027-03-01');
  assert.equal(march.weeks.at(-1)!.at(-1)!.date, '2027-04-04');
  assert.equal(march.weeks.at(-1)!.at(-1)!.inMonth, false);
  const first = march.weeks[0]![0]!;
  assert.deepEqual(first.entries.map((entry) => [entry.taskId, entry.marker]), [['site-layout', 'confirmed']]);
  assert.equal(march.weeks[0]![1]!.entries[0]!.marker, 'tentative');
  assert.equal(march.weeks[0]![1]!.isToday, true);
  // Weekends carry no work unless a task explicitly starts there.
  assert.equal(march.weeks[0]![5]!.entries.length, 0);
  // Browsing many months, including year boundaries, never changes the schedule.
  let month = '2026-11';
  for (let step = 0; step < 16; step += 1) {
    calendarMonth(schedule, month, '2027-03-02');
    month = shiftMonth(month, 1);
  }
  assert.equal(month, '2028-03');
  assert.equal(JSON.stringify(schedule), before);
});

test('calendar year boundary, leap day, explicit weekend work, undated and empty jobs', () => {
  assert.equal(shiftMonth('2027-12', 1), '2028-01');
  assert.equal(shiftMonth('2028-01', -1), '2027-12');
  assert.equal(sameDayInMonth('2028-03-31', '2028-02'), '2028-02-29');
  assert.equal(sameDayInMonth('2027-03-31', '2027-02'), '2027-02-28');
  const february = calendarMonth(fresh(null), '2028-02', '2028-02-29');
  assert.ok(february.weeks.flat().some((day) => day.date === '2028-02-29' && day.isToday && day.inMonth));
  assert.equal(february.undated.length, fresh(null).tasks.length);
  assert.ok(february.weeks.flat().every((day) => day.entries.length === 0));
  // Saturday work, explicitly pinned.
  let schedule = applyScheduleEdit(fresh(), { kind: 'moveStart', taskId: 'slab', start: '2027-12-25' });
  schedule = applyScheduleEdit(schedule, { kind: 'setDuration', taskId: 'slab', durationDays: 3 });
  const slab = taskById(schedule, 'slab');
  assert.equal(slab.finish, '2027-12-28');
  assert.deepEqual(entriesOn(schedule, '2027-12-25').map((entry) => entry.taskId), ['slab']);
  assert.equal(entriesOn(schedule, '2027-12-26').length, 0);
  assert.equal(entriesOn(schedule, '2027-12-27').some((entry) => entry.taskId === 'slab'), true);
  const december = calendarMonth(schedule, '2027-12', '2027-12-01');
  assert.equal(december.weeks.at(-1)!.at(-1)!.date, '2028-01-02');
  // Completed tasks still show, flagged complete.
  const done = applyScheduleEdit(schedule, { kind: 'setComplete', taskId: 'slab', complete: true });
  assert.equal(entriesOn(done, '2027-12-25')[0]!.complete, true);
  // Empty job.
  const empty: ScheduleDocument = { ...fresh(), tasks: [] };
  assert.equal(calendarMonth(empty, '2027-03', '2027-03-01').weeks.length, 5);
  assert.equal(initialCalendarMonth(empty, '2027-03-09'), '2027-03');
  assert.equal(initialCalendarMonth(fresh(), '2026-01-05'), '2027-03');
});

test('calendar text keeps names exactly as entered (rendering escapes them)', () => {
  const schedule = applyScheduleEdit(fresh(), { kind: 'rename', taskId: 'site-layout', name: '<b>Stake & "flag"</b>' });
  assert.equal(entriesOn(schedule, '2027-03-01')[0]!.name, '<b>Stake & "flag"</b>');
});

test('regression: confirmation is tied to the exact start it was given for', () => {
  let schedule = applyScheduleEdit(fresh(), { kind: 'setConfirmed', taskId: 'excavation', confirmed: true });
  assert.equal(taskById(schedule, 'excavation').confirmedForStart, '2027-03-02');
  // Moving away and back again does not restore a confirmation: it must be confirmed for the date again.
  schedule = applyScheduleEdit(schedule, { kind: 'moveStart', taskId: 'excavation', start: '2027-03-12' });
  assert.deepEqual([taskById(schedule, 'excavation').confirmed, taskById(schedule, 'excavation').confirmedForStart], [false, null]);
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'excavation', confirmed: true });
  assert.equal(taskById(schedule, 'excavation').confirmedForStart, '2027-03-12');
  // Marking tentative clears it.
  const tentative = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'excavation', confirmed: false });
  assert.equal(taskById(tentative, 'excavation').confirmedForStart, null);
});

test('regression: recalculation makes a confirmed task tentative when its start is not the confirmed start, or it has no date', () => {
  const confirmed = applyScheduleEdit(fresh(), { kind: 'setConfirmed', taskId: 'slab', confirmed: true });
  const tampered = structuredClone(confirmed);
  const slab = taskById(tampered, 'slab');
  slab.scheduleMode = 'pinned';
  slab.pinnedStart = '2027-05-03';
  slab.start = '2027-05-03'; // start and pin changed together, confirmation left on
  const after = recalculate(tampered);
  assert.equal(taskById(after, 'slab').start, '2027-05-03');
  assert.equal(taskById(after, 'slab').confirmed, false);
  // Re-confirmed for the new date (as a device does offline), it stays confirmed.
  taskById(tampered, 'slab').confirmedForStart = '2027-05-03';
  assert.equal(taskById(recalculate(tampered), 'slab').confirmed, true);
  // Clearing the job start leaves dependent tasks undated and never confirmed.
  const cleared = applyScheduleEdit(confirmed, { kind: 'setAnchor', anchorDate: null });
  assert.deepEqual([taskById(cleared, 'slab').start, taskById(cleared, 'slab').confirmed], [null, false]);
});

test('regression: documentProblem rejects confirmed undated tasks, empty names and unknown or missing fields', () => {
  const good = fresh(null);
  assert.equal(documentProblem('SYN-JOB-1', good), null);
  const undated = structuredClone(good);
  taskById(undated, 'slab').confirmed = true;
  assert.match(documentProblem('SYN-JOB-1', undated)!, /no date, so it cannot be confirmed/);
  const blank = structuredClone(good);
  taskById(blank, 'slab').name = '   ';
  assert.match(documentProblem('SYN-JOB-1', blank)!, /name must be 1 to/);
  const extraTask = structuredClone(good) as unknown as { tasks: Record<string, unknown>[] };
  extraTask.tasks[0]!.note = 'x';
  assert.match(documentProblem('SYN-JOB-1', extraTask)!, /unknown field note/);
  const extraDoc = { ...good, owner: 'x' };
  assert.match(documentProblem('SYN-JOB-1', extraDoc)!, /unknown field owner/);
  const missing = structuredClone(good) as unknown as { tasks: Record<string, unknown>[] };
  delete missing.tasks[0]!.confirmedForStart;
  assert.match(documentProblem('SYN-JOB-1', missing)!, /missing confirmedForStart/);
});

test('regression: a weekend Finish is refused with a workday message instead of being stored as Friday', () => {
  const schedule = fresh(); // excavation Tue 2027-03-02, 2 days
  assert.equal(refusal(() => applyScheduleEdit(schedule, { kind: 'setFinish', taskId: 'excavation', finish: '2027-03-06' })), 'finish_not_workday');
  assert.throws(
    () => applyScheduleEdit(schedule, { kind: 'setFinish', taskId: 'excavation', finish: '2027-03-07' }),
    (error: ScheduleError) => {
      assert.match(error.message, /Sun Mar 7 is a weekend\. A finish must be a workday/);
      assert.deepEqual(error.details, { finish: '2027-03-07', nearestWorkdayFinish: '2027-03-05' });
      return true;
    },
  );
  const monday = applyScheduleEdit(schedule, { kind: 'setFinish', taskId: 'excavation', finish: '2027-03-08' });
  assert.deepEqual([taskById(monday, 'excavation').finish, taskById(monday, 'excavation').durationDays], ['2027-03-08', 5]);
  // Explicit weekend work: a one-day task pinned to a Saturday may finish that Saturday.
  const weekend = applyScheduleEdit(schedule, { kind: 'moveStart', taskId: 'excavation', start: '2027-03-06' });
  const oneDay = applyScheduleEdit(weekend, { kind: 'setFinish', taskId: 'excavation', finish: '2027-03-06' });
  assert.deepEqual([taskById(oneDay, 'excavation').finish, taskById(oneDay, 'excavation').durationDays], ['2027-03-06', 1]);
});

test('regression: a link edit without predecessorId keeps the predecessor; null unlinks', () => {
  const schedule = fresh();
  const lagOnly = applyScheduleEdit(schedule, { kind: 'link', taskId: 'footings', lagDays: 2, scheduleMode: 'dependency' });
  assert.deepEqual([taskById(lagOnly, 'footings').predecessorId, taskById(lagOnly, 'footings').lagDays], ['excavation', 2]);
  const unlinked = applyScheduleEdit(schedule, { kind: 'link', taskId: 'footings', predecessorId: null, lagDays: 0, scheduleMode: 'dependency' });
  assert.equal(taskById(unlinked, 'footings').predecessorId, null);
});

test('reassigning or clearing the contractor makes a confirmed task tentative', () => {
  let schedule = fresh();
  schedule = applyScheduleEdit(schedule, { kind: 'assign', taskId: 'excavation', assignedContact: 'Sample Crew A' });
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'excavation', confirmed: true });
  assert.equal(needsConfirmation(schedule).some((task) => task.taskId === 'excavation'), false);

  const reassigned = applyScheduleEdit(schedule, { kind: 'assign', taskId: 'excavation', assignedContact: 'Sample Crew B' });
  const b = taskById(reassigned, 'excavation');
  assert.deepEqual([b.assignedContact, b.confirmed, b.confirmedForStart], ['Sample Crew B', false, null]);
  assert.equal(needsConfirmation(reassigned).some((task) => task.taskId === 'excavation'), true);

  const cleared = applyScheduleEdit(schedule, { kind: 'assign', taskId: 'excavation', assignedContact: '   ' });
  const none = taskById(cleared, 'excavation');
  assert.deepEqual([none.assignedContact, none.confirmed, none.confirmedForStart], ['', false, null]);
  assert.equal(needsConfirmation(cleared).some((task) => task.taskId === 'excavation'), true);
  // Dates do not move.
  assert.equal(none.start, taskById(schedule, 'excavation').start);
});

test('regression: a calendar day never hides its tentative work behind three confirmed tasks', () => {
  const entry = (taskId: string, marker: 'confirmed' | 'tentative'): CalendarEntry => ({ taskId, name: taskId, phaseName: '', assignedContact: '', marker, complete: false, starts: false });
  const day = [entry('a', 'confirmed'), entry('b', 'confirmed'), entry('c', 'confirmed'), entry('d', 'tentative'), entry('e', 'confirmed')];
  const preview = dayPreview(day);
  assert.deepEqual(preview.shown.map((shown) => shown.taskId), ['a', 'b', 'd']);
  assert.deepEqual([preview.hidden, preview.tentative], [2, 1]);
  // Tentative already in view, or none at all: the first three as they are.
  assert.deepEqual(dayPreview([entry('t', 'tentative'), ...day]).shown.map((shown) => shown.taskId), ['t', 'a', 'b']);
  assert.deepEqual(dayPreview(day.filter((one) => one.marker === 'confirmed')).shown.map((shown) => shown.taskId), ['a', 'b', 'c']);
  assert.deepEqual(dayPreview([entry('x', 'tentative')]), { shown: [entry('x', 'tentative')], hidden: 0, tentative: 1 });
});

test('regression: recalculate keeps a confirmation only for the contractor who confirmed', () => {
  let schedule = applyScheduleEdit(fresh(), { kind: 'assign', taskId: 'excavation', assignedContact: 'Sample Crew A' });
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'excavation', confirmed: true });
  assert.equal(taskById(schedule, 'excavation').confirmedForContact, 'Sample Crew A');
  // A whole document with a different contractor but the old confirmation: tentative.
  const swapped = structuredClone(schedule);
  taskById(swapped, 'excavation').assignedContact = 'Sample Crew B';
  const b = taskById(recalculate(swapped), 'excavation');
  assert.deepEqual([b.confirmed, b.confirmedForStart, b.confirmedForContact], [false, null, null]);
  // Reassigned and confirmed by the new contractor: kept.
  const reconfirmed = structuredClone(swapped);
  taskById(reconfirmed, 'excavation').confirmedForContact = 'Sample Crew B';
  assert.equal(taskById(recalculate(reconfirmed), 'excavation').confirmed, true);
  // Unconfirming clears both records.
  const off = taskById(applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'excavation', confirmed: false }), 'excavation');
  assert.deepEqual([off.confirmedForStart, off.confirmedForContact], [null, null]);
});

test('weekday calendar keeps Saturday starts and their real dates in a month beginning on Saturday', () => {
  const schedule = applyScheduleEdit(fresh(), { kind: 'moveStart', taskId: 'slab', start: '2027-05-01' });
  const view = weekdayCalendarMonth(schedule, '2027-05', '2027-05-01');
  assert.ok(view.weeks.every((week) => week.length === 5 && dayOfWeek(week[0]!.date) === 1 && dayOfWeek(week[4]!.date) === 5));
  const friday = view.weeks[0]![4]!;
  assert.equal(friday.date, '2027-04-30');
  // Saturday has no cell, so nothing is marked as today; Friday is not today.
  assert.equal(friday.isToday, false);
  assert.ok(view.weeks.flat().every((day) => !day.isToday));
  assert.deepEqual(friday.entries.filter(({ taskId }) => taskId === 'slab').map(({ actualDate, starts }) => [actualDate, starts]),
    [['2027-05-01', true]]);
  assert.equal(taskById(schedule, 'slab').start, '2027-05-01');
});

test('weekday calendar marks the actual local weekday as today and no cell on a weekend', () => {
  const schedule = fresh();
  const today = (date: string) => weekdayCalendarMonth(schedule, '2026-12', date).weeks.flat().filter((day) => day.isToday).map((day) => day.date);
  assert.deepEqual(today('2026-12-04'), ['2026-12-04']);
  assert.deepEqual(today('2026-12-07'), ['2026-12-07']);
  assert.deepEqual(today('2026-12-05'), []);
  assert.deepEqual(today('2026-12-06'), []);
  // The day after the last Sunday of a month that fills the extra week.
  assert.deepEqual(weekdayCalendarMonth(schedule, '2027-02', '2027-03-01').weeks.flat().filter((day) => day.isToday).map((day) => day.date), ['2027-03-01']);
});

test('weekday calendar shows a Sunday start once on Monday, labelled with its real date', () => {
  const pinned = applyScheduleEdit(fresh(), { kind: 'moveStart', taskId: 'slab', start: '2027-10-31' });
  const schedule = applyScheduleEdit(pinned, { kind: 'setDuration', taskId: 'slab', durationDays: 3 });
  const [monday, tuesday] = weekdayCalendarMonth(schedule, '2027-10', '2027-10-31').weeks.at(-1)!;
  assert.equal(monday!.date, '2027-11-01');
  assert.deepEqual(monday!.entries.filter(({ taskId }) => taskId === 'slab').map(({ actualDate, starts }) => [actualDate, starts]),
    [['2027-10-31', true]]);
  assert.ok(tuesday!.entries.some(({ taskId, actualDate, starts }) => taskId === 'slab' && actualDate === '2027-11-02' && !starts));
});

test('weekday calendar preserves both working days of a task spanning a weekend', () => {
  const pinned = applyScheduleEdit(fresh(), { kind: 'moveStart', taskId: 'slab', start: '2027-11-05' });
  const schedule = applyScheduleEdit(pinned, { kind: 'setDuration', taskId: 'slab', durationDays: 2 });
  const days = weekdayCalendarMonth(schedule, '2027-11', '2027-11-05').weeks.flat();
  const appearances = days.flatMap(({ date, entries }) =>
    entries.filter(({ taskId }) => taskId === 'slab').map(({ actualDate, starts }) => [date, actualDate, starts]));
  assert.deepEqual(appearances, [
    ['2027-11-05', '2027-11-05', true],
    ['2027-11-08', '2027-11-08', false],
  ]);
});
