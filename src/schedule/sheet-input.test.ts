import assert from 'node:assert/strict';
import test from 'node:test';
import { applyScheduleEdit } from './engine.ts';
import { taskById } from './model.ts';
import { cancelLink, clearAnchorEffect, datePending, draftLag, fieldUnchanged, lagPredecessor, linkEffect, linkPending, newTaskId, parseDateText, parseDuration, parseLag, parseTaskName, pickedDate, pickPredecessor, resetNativeInput, startScheduleAnchor, syncedFieldText, unpinEffect, type LinkDraft } from './sheet-input.ts';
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

test('regression: a sheet predecessor or lag change releases a pin and says first what moves and what turns tentative', () => {
  let schedule = fresh();
  // Footings is pinned two weeks late and confirmed there; foundation follows it and is confirmed too.
  schedule = applyScheduleEdit(schedule, { kind: 'moveStart', taskId: 'footings', start: '2027-03-22' });
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'footings', confirmed: true });
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'foundation', confirmed: true });

  const lag = linkEffect(schedule, 'footings', 'excavation', 1);
  assert.deepEqual(lag.edit, { kind: 'link', taskId: 'footings', predecessorId: 'excavation', lagDays: 1, scheduleMode: 'dependency' });
  assert.equal(
    lag.prompt,
    'Following Excavation +1d releases the pin on Mon Mar 22 and moves Footings and inspection from Mon Mar 22 to Fri Mar 5 and makes it tentative. This task follows it and turns tentative: Foundation walls. It will no longer hold a firm date: it moves whenever Excavation moves.',
  );
  const applied = applyScheduleEdit(schedule, lag.edit);
  const footings = taskById(applied, 'footings');
  assert.deepEqual([footings.scheduleMode, footings.pinnedStart, footings.start, footings.confirmed], ['dependency', null, '2027-03-05', false]);
  assert.equal(taskById(applied, 'foundation').confirmed, false);

  // A dependency task whose change costs no confirmation applies at once.
  const plain = linkEffect(fresh(), 'slab', 'foundation', 0);
  assert.equal(plain.prompt, null);
  assert.equal(plain.edit.kind === 'link' && plain.edit.scheduleMode, 'dependency');
  // A loop is refused before anything is asked.
  assert.throws(() => linkEffect(fresh(), 'site-layout', 'slab', 0), /loop/);
});

test('Unpin names downstream tasks that will turn tentative', () => {
  let schedule = fresh();
  schedule = applyScheduleEdit(schedule, { kind: 'moveStart', taskId: 'footings', start: '2027-03-22' });
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'foundation', confirmed: true });
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'slab', confirmed: true });
  const effect = unpinEffect(schedule, 'footings')!;
  assert.deepEqual(effect.othersTentative, ['Foundation walls', 'Slab pour']);
  assert.equal(effect.text, 'Unpinning moves Footings and inspection from Mon Mar 22 to Thu Mar 4. These tasks follow it and turn tentative: Foundation walls, Slab pour.');
});

test('clearing the job start counts only tasks that lose their date', () => {
  let schedule = fresh();
  assert.equal(clearAnchorEffect(schedule).undated, schedule.tasks.length);
  // Pin footings: it and every task behind it keep their dates.
  schedule = applyScheduleEdit(schedule, { kind: 'moveStart', taskId: 'footings', start: '2027-03-22' });
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'excavation', confirmed: true });
  const effect = clearAnchorEffect(schedule);
  assert.equal(effect.undated, 2, 'site layout and excavation only');
  assert.deepEqual(effect.othersTentative, ['Excavation']);
});

test('regression: releasing a pin through a predecessor or lag change always asks first, even when the date stays the same', () => {
  // Pin footings on the date its dependency already gives it: the link change keeps the date and costs no confirmation.
  let schedule = fresh();
  const calculated = taskById(schedule, 'footings').start!;
  schedule = applyScheduleEdit(schedule, { kind: 'setScheduleMode', taskId: 'footings', scheduleMode: 'pinned' });
  assert.equal(taskById(schedule, 'footings').pinnedStart, calculated);
  const same = linkEffect(schedule, 'footings', 'excavation', 0);
  assert.equal(taskById(applyScheduleEdit(schedule, same.edit), 'footings').start, calculated, 'the date does not move now');
  assert.notEqual(same.prompt, null);
  assert.match(same.prompt!, /releases the pin on .* keeps Footings and inspection on .*It will no longer hold a firm date: it moves whenever Excavation moves\./);
  // The same link on a task that is not pinned applies at once.
  assert.equal(linkEffect(fresh(), 'footings', 'excavation', 0).prompt, null);
});

test('regression: a full, changed date shows as ready to save; partial typing and the saved value do not', () => {
  assert.equal(datePending('2027-03-25', '2027-03-12'), true);
  assert.equal(datePending('2027-03-12', '2027-03-12'), false);
  for (const partial of ['', '0202-03-25', '2027-02-30']) assert.equal(datePending(partial, '2027-03-12'), false, partial);
  assert.equal(datePending('2027-03-25', ''), true, 'an undated task given a date');
});

test('regression: a lag edit uses the predecessor showing in the picker, and picking again drops an open prompt', () => {
  let schedule = fresh();
  schedule = applyScheduleEdit(schedule, { kind: 'moveStart', taskId: 'slab', start: '2027-05-03' });
  let draft: LinkDraft<string> = { choice: taskById(schedule, 'slab').predecessorId ?? '', prompt: null };
  // Pick a new predecessor and go straight to lag: the lag request carries the new predecessor, not the saved one.
  draft = pickPredecessor(draft, 'excavation');
  assert.equal(lagPredecessor(draft), 'excavation');
  const effect = linkEffect(schedule, 'slab', lagPredecessor(draft), 2);
  assert.deepEqual(effect.edit, { kind: 'link', taskId: 'slab', predecessorId: 'excavation', lagDays: 2, scheduleMode: 'dependency' });
  // The pinned slab asks first; changing the picker while that prompt is open drops it.
  assert.notEqual(effect.prompt, null);
  draft = { ...draft, prompt: effect.prompt };
  draft = pickPredecessor(draft, 'footings');
  assert.deepEqual(draft, { choice: 'footings', prompt: null, lag: null });
  // Re-picking the same choice keeps the prompt.
  const asked: LinkDraft<string> = { choice: 'footings', prompt: 'ask' };
  assert.equal(pickPredecessor(asked, 'footings'), asked);
  assert.equal(lagPredecessor({ choice: '' }), null, 'Job start');
});

test('regression: Start schedule refuses a half-typed job start instead of creating an undated schedule', () => {
  const half = startScheduleAnchor('', true);
  assert.equal(half.ok, false);
  assert.match((half as { message: string }).message, /not a full date.*or clear it/);
  assert.deepEqual(startScheduleAnchor('', false), { ok: true, value: null });
  assert.deepEqual(startScheduleAnchor('2027-03-01', false), { ok: true, value: '2027-03-01' });
  assert.equal(startScheduleAnchor('0202-03-01', false).ok, false);
});

test('regression: a typed lag waiting on a prompt stays visible and carries across a new predecessor pick', () => {
  let schedule = fresh();
  schedule = applyScheduleEdit(schedule, { kind: 'moveStart', taskId: 'slab', start: '2027-05-03' });
  const slab = taskById(schedule, 'slab');
  const saved = slab.predecessorId ?? '';
  // Typing lag 3 on the pinned slab opens a prompt: the typed lag is held in the draft and shown in the field.
  const effect = linkEffect(schedule, 'slab', saved || null, 3);
  assert.notEqual(effect.prompt, null);
  let draft: LinkDraft<string> = { choice: saved, prompt: effect.prompt, lag: 3 };
  assert.equal(draftLag(draft, slab.lagDays), 3, 'the lag field shows the typed lag, not the saved one');
  assert.equal(linkPending(draft, saved, slab.lagDays), true);
  // Picking another predecessor drops the prompt but keeps the typed lag, so Apply uses it.
  draft = pickPredecessor(draft, 'excavation');
  assert.equal(draft.prompt, null);
  assert.equal(draftLag(draft, slab.lagDays), 3);
  const applied = linkEffect(schedule, 'slab', lagPredecessor(draft), draftLag(draft, slab.lagDays));
  assert.deepEqual(applied.edit, { kind: 'link', taskId: 'slab', predecessorId: 'excavation', lagDays: 3, scheduleMode: 'dependency' });
  // Picking back to the saved predecessor still leaves the typed lag pending, so it is not silently dropped.
  draft = pickPredecessor(draft, saved);
  assert.equal(linkPending(draft, saved, slab.lagDays), true);
  // Nothing typed: the saved lag applies and nothing is pending.
  const untouched: LinkDraft<string> = { choice: saved, prompt: null, lag: null };
  assert.equal(draftLag(untouched, slab.lagDays), slab.lagDays);
  assert.equal(linkPending(untouched, saved, slab.lagDays), false);
});

test('regression: an empty date field holding a half-typed date is refused, not read as unchanged', () => {
  const partial = parseDateText('', 'Job start', true);
  assert.equal(partial.ok, false);
  assert.match((partial as { message: string }).message, /Job start is not a full date/);
  assert.equal(parseDateText('', 'Start').ok, false, 'a blank date is still refused');
  assert.deepEqual(parseDateText('2027-03-01', 'Start', false), { ok: true, value: '2027-03-01' });
});

test('regression: Cancel on a pending After change drops a typed lag, so leaving the lag field later commits nothing', () => {
  const schedule = fresh();
  const slab = taskById(schedule, 'slab');
  const saved = slab.predecessorId ?? '';
  const savedLag = String(slab.lagDays);
  // Pick a different After: Apply and Cancel appear.
  let draft: LinkDraft<string> = { choice: saved, prompt: null };
  draft = pickPredecessor(draft, 'excavation');
  assert.equal(linkPending(draft, saved, slab.lagDays), true);
  // Type a lag in the lag field without pressing Enter: it is the field's own text, not yet in the draft.
  let field = { text: '5', synced: { value: String(draftLag(draft, slab.lagDays)), reset: draft.reset ?? 0 } };
  assert.equal(fieldUnchanged(field.text, field.synced.value, false), false, 'leaving now would commit the typed lag');
  // Click Cancel. The saved lag the field shows is unchanged, so only the reset count tells the field to drop its text.
  draft = cancelLink(draft, saved);
  assert.equal(draft.choice, saved);
  assert.equal(linkPending(draft, saved, slab.lagDays), false);
  const next = { value: String(draftLag(draft, slab.lagDays)), reset: draft.reset ?? 0 };
  assert.equal(next.value, field.synced.value, 'the saved lag shown did not change');
  field = { text: syncedFieldText(field.text, field.synced, next), synced: next };
  assert.equal(field.text, savedLag);
  // Leaving the lag field now has nothing to commit.
  assert.equal(fieldUnchanged(field.text, field.synced.value, false), true);
  // A later pick keeps the reset count, so the field does not reset again on its own.
  assert.equal(pickPredecessor(draft, 'excavation').reset, draft.reset);
  assert.equal(syncedFieldText('7', next, { ...next }), '7', 'typed text stays when nothing changed');
});

test('regression: Put it back and Escape clear a half-typed date from a blank date field', () => {
  // A blank date field holding a half-typed date reads as '' to React, so the element itself must be reset.
  const element = { value: '2027-03-' };
  resetNativeInput(element, '');
  assert.equal(element.value, '');
  resetNativeInput(null, '');
  const dated = { value: '' };
  resetNativeInput(dated, '2027-03-01');
  assert.equal(dated.value, '2027-03-01');
});
