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
  localFromServer,
  markSending,
  nextSave,
  reconcileAfterUnknown,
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
  record = applySaveConflict(record, { serverRevision: 5, serverDocument: server });
  assert.equal(record.saveState, 'conflict');
  assert.equal(taskById(record.document, 'site-layout').confirmed, true);
  assert.equal(nextSave(record), null);
  assert.match(scheduleSaveText(record), /Someone else saved revision 5\. Your edits are still on this device and were not sent\./);
  assert.deepEqual(scheduleDifferences(record.document, server), ['Site layout and stakes: confirmed here, tentative saved; contractor "none" vs "Sample Survey"']);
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
  record = applySaveUnknown(record, { retryScheduled: false });
  assert.equal(nextSave(record), null, 'no resend before the server is read');
  assert.equal(scheduleSaveText(record), 'The last save was not confirmed. Your edits are on this device. Reconnect to check whether it saved.');
  assert.match(scheduleSaveText(applySaveUnknown(record, { retryScheduled: true })), /will check the server and retry when service returns/);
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
  record = applySaveUnknown(markSending(record), { retryScheduled: true });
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
  record = applySaveRefused(markSending(record), { code: 'request_id_reused', message: 'This requestId was already used for a different request.' });
  assert.equal(nextSave(record), null);
  assert.equal(record.retryScheduled, false);
  assert.match(scheduleSaveText(record), /refused this save: This requestId was already used for a different request\. Your edits are still on this device\./);
  assert.equal(taskById(record.document, 'slab').durationDays, 2);
});
