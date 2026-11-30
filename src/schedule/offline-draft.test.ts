import assert from 'node:assert/strict';
import test from 'node:test';
import { applyScheduleEdit } from './engine.ts';
import { taskById } from './model.ts';
import {
  applySaveAccepted,
  applySaveConflict,
  applySaveRefused,
  applySaveUnknown,
  editLocal,
  keepDeviceCopy,
  localFromNewSchedule,
  localFromServer,
  markSending,
  nextSave,
  reconcileAfterUnknown,
  recoverAfterReload,
  retryAfterRefusal,
  recoverStaleSending,
  scheduleDifferences,
  scheduleSaveText,
  useServerCopy,
} from './offline-draft.ts';
import { startFromTemplate, scheduleTemplates } from './templates.ts';

function ids() {
  let next = 0;
  return () => `req-${++next}`;
}

const base = startFromTemplate(scheduleTemplates[0]!, 'SYN-JOB-1', '2027-03-01');

test('offline edits queue on the device and coalesce into one save', () => {
  const newId = ids();
  let record = localFromServer('SYN-JOB-1', { revision: 3, document: base });
  assert.equal(scheduleSaveText(record), 'Saved, revision 3.');
  record = editLocal(record, { kind: 'moveStart', taskId: 'excavation', start: '2027-03-12' }, newId);
  record = editLocal(record, { kind: 'assign', taskId: 'excavation', assignedContact: 'Sample Crew' }, newId);
  assert.equal(record.saveState, 'local');
  assert.equal(scheduleSaveText(record), 'On this device. Not sent yet.');
  const send = nextSave(record)!;
  assert.equal(send.requestId, 'req-1');
  assert.equal(send.baseRevision, 3);
  assert.equal(taskById(send.schedule, 'excavation').assignedContact, 'Sample Crew');
  // A refused edit leaves the record unchanged.
  assert.throws(() => editLocal(record, { kind: 'setDuration', taskId: 'excavation', durationDays: 0 }, newId));
});

test('edits made while a save is in flight become the next save after the ack', () => {
  const newId = ids();
  let record = localFromServer('SYN-JOB-1', { revision: 1, document: base });
  record = editLocal(record, { kind: 'setDuration', taskId: 'framing', durationDays: 9 }, newId);
  record = markSending(record);
  const sent = record.pending!.document;
  assert.equal(nextSave(record), null);
  record = editLocal(record, { kind: 'setDuration', taskId: 'roofing', durationDays: 4 }, newId);
  // The in-flight request body is frozen.
  assert.equal(record.pending!.document, sent);
  record = applySaveAccepted(record, { requestId: 'req-1', revision: 2, schedule: sent }, newId);
  assert.equal(record.saveState, 'local');
  assert.equal(record.baseRevision, 2);
  assert.equal(record.pending!.requestId, 'req-2');
  assert.equal(taskById(record.pending!.document, 'roofing').durationDays, 4);
  record = markSending(record);
  record = applySaveAccepted(record, { requestId: 'req-2', revision: 3, schedule: record.pending!.document }, newId);
  assert.equal(record.saveState, 'synced');
  assert.equal(record.pending, null);
});

test('a stale save keeps device edits and shows the saved copy beside them', () => {
  const newId = ids();
  let record = localFromServer('SYN-JOB-1', { revision: 4, document: base });
  record = editLocal(record, { kind: 'setConfirmed', taskId: 'site-layout', confirmed: true }, newId);
  record = markSending(record);
  const server = applyScheduleEdit(base, { kind: 'assign', taskId: 'site-layout', assignedContact: 'Sample Survey' });
  record = applySaveConflict(record, 'req-1', { serverRevision: 5, serverDocument: server });
  assert.equal(record.saveState, 'conflict');
  assert.equal(taskById(record.document, 'site-layout').confirmed, true);
  assert.equal(nextSave(record), null);
  assert.match(scheduleSaveText(record), /Someone else saved revision 5\. Your edits are still on this device and were not sent\./);
  assert.deepEqual(scheduleDifferences(record.document, server), ['Site layout and stakes: confirmed here, tentative in saved copy; contractor "none" vs "Sample Survey"']);
  // More edits while in conflict stay on the device.
  record = editLocal(record, { kind: 'setComplete', taskId: 'site-layout', complete: true }, newId);
  assert.equal(record.saveState, 'conflict');
  const kept = keepDeviceCopy(record, newId);
  assert.equal(kept.baseRevision, 5);
  assert.equal(kept.saveState, 'local');
  assert.equal(nextSave(kept)!.baseRevision, 5);
  assert.notEqual(nextSave(kept)!.requestId, 'req-1');
  const used = useServerCopy(record);
  assert.equal(used.saveState, 'synced');
  assert.equal(taskById(used.document, 'site-layout').assignedContact, 'Sample Survey');
});

test('unknown save outcome: read first, converge when it landed, never resend blindly', () => {
  const newId = ids();
  let record = localFromServer('SYN-JOB-1', { revision: 7, document: base });
  record = editLocal(record, { kind: 'moveStart', taskId: 'framing', start: '2027-04-05' }, newId);
  record = markSending(record);
  const sent = record.pending!.document;
  record = applySaveUnknown(record, 'req-1', { retryScheduled: false });
  assert.equal(nextSave(record), null, 'no resend before the server is read');
  assert.equal(scheduleSaveText(record), 'The last save was not confirmed. Your edits are on this device. Reconnect to check whether it saved.');
  assert.match(scheduleSaveText(applySaveUnknown(record, 'req-1', { retryScheduled: true })), /will check the server again shortly/);
  // Coalesce edits while held.
  record = editLocal(record, { kind: 'setDuration', taskId: 'roofing', durationDays: 5 }, newId);
  assert.equal(record.pending!.document, sent);

  // An unreadable or ambiguous read changes nothing.
  assert.equal(reconcileAfterUnknown(record, 'unreadable', newId), record);

  // It landed: converge without resending; the coalesced edit becomes the next save on top of it.
  const landed = reconcileAfterUnknown(record, { revision: 8, document: sent, history: [{ requestId: 'req-1', revision: 8 }] }, newId);
  assert.equal(landed.baseRevision, 8);
  assert.equal(landed.saveState, 'local');
  assert.equal(nextSave(landed)!.requestId, 'req-2');
  assert.equal(nextSave(landed)!.baseRevision, 8);

  // It did not land and the server is unchanged: retry the same request.
  const retry = reconcileAfterUnknown(record, { revision: 7, document: base, history: [] }, newId);
  assert.equal(retry.saveState, 'local');
  assert.equal(nextSave(retry)!.requestId, 'req-1');
  assert.equal(nextSave(retry)!.schedule.tasks.find((task) => task.taskId === 'framing')!.start, '2027-04-05');

  // It did not land and someone else saved: conflict, nothing overwritten.
  const other = applyScheduleEdit(base, { kind: 'setDuration', taskId: 'slab', durationDays: 2 });
  const conflict = reconcileAfterUnknown(record, { revision: 8, document: other, history: [{ requestId: 'someone-else', revision: 8 }] }, newId);
  assert.equal(conflict.saveState, 'conflict');
  assert.equal(conflict.conflict!.serverRevision, 8);
  assert.equal(taskById(conflict.document, 'roofing').durationDays, 5);
});

test('landed write with no later device edits adopts the newest server copy', () => {
  const newId = ids();
  let record = localFromServer('SYN-JOB-1', { revision: 2, document: base });
  record = editLocal(record, { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, newId);
  record = applySaveUnknown(markSending(record), 'req-1', { retryScheduled: true });
  const later = applyScheduleEdit(record.pending!.document, { kind: 'assign', taskId: 'slab', assignedContact: 'Sample Concrete' });
  const settled = reconcileAfterUnknown(record, { revision: 4, document: later, history: [{ requestId: 'req-1', revision: 3 }, { requestId: 'other', revision: 4 }] }, newId);
  assert.equal(settled.saveState, 'synced');
  assert.equal(settled.baseRevision, 4);
  assert.equal(taskById(settled.document, 'slab').assignedContact, 'Sample Concrete');
});

test('a refused save is kept on the device and not retried', () => {
  const newId = ids();
  let record = localFromServer('SYN-JOB-1', { revision: 1, document: base });
  record = editLocal(record, { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, newId);
  record = applySaveRefused(markSending(record), record.pending!.requestId, { code: 'request_id_reused', message: 'This requestId was already used for a different request.' });
  assert.equal(nextSave(record), null);
  assert.equal(record.retryScheduled, false);
  assert.match(scheduleSaveText(record), /refused this save: This requestId was already used for a different request\. Your edits are still on this device\./);
  assert.equal(taskById(record.document, 'slab').durationDays, 2);
});

test('regression: a refused save recovers on the next edit with a fresh requestId', () => {
  const newId = ids();
  let record = localFromServer('SYN-JOB-1', { revision: 1, document: base });
  record = editLocal(record, { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, newId);
  record = applySaveRefused(markSending(record), record.pending!.requestId, { code: 'invalid_input', message: 'schedule: bad.' });
  assert.equal(record.saveState, 'refused');
  assert.equal(nextSave(record), null);
  record = editLocal(record, { kind: 'setDuration', taskId: 'slab', durationDays: 3 }, newId);
  assert.equal(record.saveState, 'local');
  assert.equal(record.refusal, null);
  assert.equal(record.pending!.submitted, false);
  assert.equal(record.pending!.sentOnce, false);
  const send = nextSave(record)!;
  assert.equal(send.requestId, 'req-2');
  assert.equal(send.baseRevision, 1);
  assert.equal(taskById(send.schedule, 'slab').durationDays, 3);
  // Later saves work normally again.
  record = applySaveAccepted(markSending(record), { requestId: 'req-2', revision: 2, schedule: send.schedule }, newId);
  assert.equal(record.saveState, 'synced');
});

test('regression: Send again after a refusal uses a new requestId without another edit', () => {
  const newId = ids();
  let record = localFromServer('SYN-JOB-1', { revision: 1, document: base });
  record = editLocal(record, { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, newId);
  record = applySaveRefused(markSending(record), record.pending!.requestId, { code: 'request_id_reused', message: 'reused.' });
  const retried = retryAfterRefusal(record, newId);
  assert.equal(retried.saveState, 'local');
  assert.equal(nextSave(retried)!.requestId, 'req-2');
  assert.equal(taskById(nextSave(retried)!.schedule, 'slab').durationDays, 2);
  assert.equal(retryAfterRefusal(retried, newId), retried, 'only a refused record changes');
});

test('regression: after an unknown outcome is reconciled, a new edit gets a new requestId; an unchanged resend keeps the old one', () => {
  const newId = ids();
  let record = localFromServer('SYN-JOB-1', { revision: 7, document: base });
  record = editLocal(record, { kind: 'setDuration', taskId: 'framing', durationDays: 9 }, newId);
  record = applySaveUnknown(markSending(record), 'req-1', { retryScheduled: true });
  const sentBody = structuredClone(record.pending!.document);
  record = reconcileAfterUnknown(record, { revision: 7, document: base, history: [] }, newId);
  assert.equal(record.saveState, 'local');
  // Unchanged: the same requestId is resent with exactly the same body.
  assert.equal(nextSave(record)!.requestId, 'req-1');
  assert.deepEqual(nextSave(record)!.schedule, sentBody);
  // A new edit before the resend: the old requestId is never reused with a different body.
  const edited = editLocal(record, { kind: 'setDuration', taskId: 'roofing', durationDays: 4 }, newId);
  const send = nextSave(edited)!;
  assert.equal(send.requestId, 'req-2');
  assert.equal(taskById(send.schedule, 'framing').durationDays, 9);
  assert.equal(taskById(send.schedule, 'roofing').durationDays, 4);
  assert.equal(edited.pending!.sentOnce, false);
  // An edit that leaves the document identical to the sent body keeps the original request.
  const back = editLocal(record, { kind: 'setDuration', taskId: 'framing', durationDays: 9 }, newId);
  assert.equal(nextSave(back)!.requestId, 'req-1');
});

test('a record left sending by a closed page reloads as uncertain, so the server is read before any resend', () => {
  const newId = ids();
  let record = localFromServer('SYN-JOB-1', { revision: 2, document: base });
  record = markSending(editLocal(record, { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, newId));
  const reloaded = recoverAfterReload(JSON.parse(JSON.stringify(record)));
  assert.equal(reloaded.saveState, 'uncertain');
  assert.equal(nextSave(reloaded), null);
  assert.equal(recoverAfterReload(localFromServer('SYN-JOB-1', { revision: 2, document: base })).saveState, 'synced');
});

test('a schedule started on the device is created by its first save (baseRevision 0)', () => {
  const record = localFromNewSchedule('SYN-JOB-1', base, ids());
  assert.equal(record.saveState, 'local');
  assert.deepEqual([nextSave(record)!.requestId, nextSave(record)!.baseRevision], ['req-1', 0]);
});

test('regression: conflict differences show the exact predecessor and lag on each side', () => {
  const device = applyScheduleEdit(base, { kind: 'link', taskId: 'slab', predecessorId: 'footings', lagDays: 1, scheduleMode: 'dependency' });
  const slab = scheduleDifferences(device, base).find((line) => line.startsWith('Slab pour:'))!;
  assert.match(slab, /follows "Footings and inspection" \+1d here, "Foundation walls" \+2d in saved copy/);
  const anchored = applyScheduleEdit(base, { kind: 'link', taskId: 'slab', predecessorId: null, lagDays: -1, scheduleMode: 'dependency' });
  assert.match(scheduleDifferences(anchored, base).join('\n'), /follows Job start -1d here/);
});

test('regression: a stale sending record from a closed tab becomes uncertain only after its lease', () => {
  const sending = markSending(editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, ids()), 1_000);
  assert.equal(sending.sendingAt, 1_000);
  assert.equal(recoverStaleSending(sending, 20_000, 30_000), sending, 'still within the lease');
  const recovered = recoverStaleSending(sending, 31_000, 30_000);
  assert.deepEqual([recovered.saveState, recovered.retryScheduled, recovered.pending!.requestId], ['uncertain', false, 'req-1']);
  assert.equal(nextSave(recovered), null, 'the server is read before anything is sent');
  // No time on it (an older stored record) or Check now (lease 0): recovered at once.
  assert.equal(recoverStaleSending({ ...sending, sendingAt: undefined }, 1_001, 30_000).saveState, 'uncertain');
  assert.equal(recoverStaleSending(sending, 0, 0).saveState, 'uncertain');
});

test('regression: a late unknown answer never touches a draft another tab already settled or a newer edit replaced', () => {
  const newId = ids();
  const sending = markSending(editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, newId));
  // Another tab found the save landed and settled the draft.
  const settled = reconcileAfterUnknown({ ...sending, saveState: 'uncertain' }, { revision: 2, document: sending.pending!.document, history: [{ requestId: 'req-1', revision: 2 }] }, newId);
  assert.equal(settled.saveState, 'synced');
  assert.equal(applySaveUnknown(settled, 'req-1', { retryScheduled: true }), settled);
  // That tab then made a new edit (new requestId, not sent yet).
  const newer = editLocal(settled, { kind: 'setDuration', taskId: 'roofing', durationDays: 6 }, newId);
  assert.equal(newer.pending!.requestId, 'req-2');
  assert.equal(applySaveUnknown(newer, 'req-1', { retryScheduled: true }), newer);
  assert.equal(newer.saveState, 'local');
  assert.equal(newer.pending!.submitted, false);
});

test('regression: a late conflict or refusal never reopens a settled draft or marks a newer edit', () => {
  const newId = ids();
  const sending = markSending(editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, newId));
  const settled = applySaveAccepted(sending, { requestId: 'req-1', revision: 2, schedule: sending.pending!.document }, newId);
  const other = applyScheduleEdit(base, { kind: 'setDuration', taskId: 'framing', durationDays: 9 });
  assert.equal(applySaveConflict(settled, 'req-1', { serverRevision: 3, serverDocument: other }), settled);
  assert.equal(applySaveRefused(settled, 'req-1', { code: 'invalid_input', message: 'late.' }), settled);
  const newer = editLocal(settled, { kind: 'setDuration', taskId: 'roofing', durationDays: 6 }, newId);
  assert.equal(applySaveConflict(newer, 'req-1', { serverRevision: 3, serverDocument: other }), newer);
  assert.equal(applySaveRefused(newer, 'req-1', { code: 'invalid_input', message: 'late.' }), newer);
  // The answer for the save actually in flight still applies.
  const inFlight = markSending(newer);
  assert.equal(applySaveConflict(inFlight, 'req-2', { serverRevision: 3, serverDocument: other }).saveState, 'conflict');
  assert.equal(applySaveRefused(inFlight, 'req-2', { code: 'invalid_input', message: 'bad.' }).saveState, 'refused');
  assert.equal(applySaveUnknown(inFlight, 'req-2', { retryScheduled: false }).saveState, 'uncertain');
});
