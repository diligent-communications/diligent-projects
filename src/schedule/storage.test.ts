import assert from 'node:assert/strict';
import test from 'node:test';
import type { ScheduleDocument } from './model.ts';
import { editLocal, keepDeviceCopy, localFromServer, markSending, nextSave, type LocalSchedule, type ServerSchedule } from './offline-draft.ts';
import { createScheduleDraftStorage, deviceScheduleDraftStorage, scheduleDraftKey, type KeyValueStorage } from './storage.ts';
import { openScheduleDraft, syncScheduleOnce, type ScheduleSaveAnswer, type ScheduleTransport } from './sync.ts';
import { scheduleTemplates, startFromTemplate } from './templates.ts';

const base = startFromTemplate(scheduleTemplates[0]!, 'SYN-JOB-1', '2027-03-01');

function mapStorage() {
  const values = new Map<string, string>();
  const backing: KeyValueStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
  return { values, backing };
}

function ids() {
  let next = 0;
  return () => `req-${++next}`;
}

function edited(revision = 1) {
  return editLocal(localFromServer('SYN-JOB-1', { revision, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, ids());
}

test('device storage keeps a draft across a reload', () => {
  const { backing } = mapStorage();
  const storage = createScheduleDraftStorage(backing);
  assert.equal(storage.durable, true);
  assert.deepEqual(storage.load('SYN-JOB-1'), { status: 'none' });
  const record = edited(3);
  assert.equal(storage.save(record), true);
  // A new page: a new storage object over the same backing.
  const loaded = createScheduleDraftStorage(backing).load('SYN-JOB-1');
  assert.equal(loaded.status, 'loaded');
  assert.deepEqual((loaded as { record: LocalSchedule }).record, record);
  assert.equal(createScheduleDraftStorage(backing).load('SYN-JOB-2').status, 'none');
});

test('regression: a draft saved while sending reloads as uncertain (check-then-retry)', () => {
  const { backing } = mapStorage();
  createScheduleDraftStorage(backing).save(markSending(edited(3)));
  const loaded = createScheduleDraftStorage(backing).load('SYN-JOB-1');
  assert.equal(loaded.status, 'loaded');
  if (loaded.status !== 'loaded') return;
  assert.equal(loaded.recoveredFromSending, true);
  assert.equal(loaded.record.saveState, 'uncertain');
  assert.equal(loaded.record.pending!.requestId, 'req-1');
  assert.equal(nextSave(loaded.record), null, 'nothing is resent before the server is read');
});

test('an unreadable stored draft is set aside, not overwritten, and reported', () => {
  const { values, backing } = mapStorage();
  const key = scheduleDraftKey('SYN-JOB-1');
  values.set(key, '{"version":1,"record":{"jobId":"SYN-JOB-1"}}');
  const loaded = createScheduleDraftStorage(backing, { now: () => 'T1' }).load('SYN-JOB-1');
  assert.deepEqual(loaded, { status: 'damaged', movedTo: `${key}.unreadable.T1` });
  assert.equal(values.get(`${key}.unreadable.T1`), '{"version":1,"record":{"jobId":"SYN-JOB-1"}}');
  assert.equal(values.has(key), false);
  values.set(key, 'not json');
  assert.equal(createScheduleDraftStorage(backing, { now: () => 'T2' }).load('SYN-JOB-1').status, 'damaged');
  // A draft for another job under this key is not loaded.
  values.set(key, JSON.stringify({ version: 1, record: { ...edited(), jobId: 'SYN-JOB-2' } }));
  assert.equal(createScheduleDraftStorage(backing, { now: () => 'T3' }).load('SYN-JOB-1').status, 'damaged');
});

test('without usable storage the draft lives in memory and says so; a failed write is reported', () => {
  const memory = createScheduleDraftStorage(null);
  assert.equal(memory.durable, false);
  assert.equal(memory.save(edited()), true);
  assert.equal(memory.load('SYN-JOB-1').status, 'loaded');
  const full = createScheduleDraftStorage({
    getItem: () => null,
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {},
  });
  assert.equal(full.save(edited()), false);
});

test('regression: storage that can be read but not written still shows the draft already on the device', () => {
  const { values, backing } = mapStorage();
  const record = edited(3);
  createScheduleDraftStorage(backing).save(record);
  const stored = values.get(scheduleDraftKey('SYN-JOB-1'));
  // Now full (or read-only): every write throws, reads still work.
  const full: KeyValueStorage = {
    getItem: backing.getItem,
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {
      throw new Error('blocked');
    },
  };
  const storage = deviceScheduleDraftStorage(full);
  assert.equal(storage.durable, false);
  const loaded = storage.load('SYN-JOB-1');
  assert.equal(loaded.status, 'loaded');
  assert.deepEqual((loaded as { record: LocalSchedule }).record, record);
  // New edits are kept in memory over it; the stored entry is never changed.
  const next = editLocal(record, { kind: 'setDuration', taskId: 'slab', durationDays: 4 }, ids());
  assert.equal(storage.save(next), true);
  assert.deepEqual((storage.load('SYN-JOB-1') as { record: LocalSchedule }).record, next);
  storage.remove('SYN-JOB-1');
  assert.equal(storage.load('SYN-JOB-1').status, 'none');
  assert.equal(values.get(scheduleDraftKey('SYN-JOB-1')), stored);
  // The screen says the device copy is shown but new edits cannot be saved to it.
  const opened = openScheduleDraft(deviceScheduleDraftStorage(full), 'SYN-JOB-1', null, 'unknown');
  assert.deepEqual(opened.record, record);
  assert.equal(opened.notice?.tone, 'warning');
  assert.match(opened.notice!.text, /copy already on this device is shown, but new edits cannot be saved/);
  // Storage that cannot be read either falls back to memory only.
  const blocked = deviceScheduleDraftStorage({
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: full.setItem,
    removeItem: full.removeItem,
  });
  assert.equal(blocked.durable, false);
  assert.equal(blocked.load('SYN-JOB-1').status, 'none');
  // Writable storage is used directly.
  assert.equal(deviceScheduleDraftStorage(backing).durable, true);
});

test('another tab writing the same job is delivered to subscribers', () => {
  const { backing } = mapStorage();
  type Listener = (event: { key: string | null; newValue: string | null }) => void;
  const listeners: Listener[] = [];
  const events = {
    addEventListener: (_type: 'storage', listener: Listener) => {
      listeners.push(listener);
    },
    removeEventListener: () => {},
  };
  const storage = createScheduleDraftStorage(backing, { events });
  const seen: string[] = [];
  storage.subscribe('SYN-JOB-1', (loaded) => {
    seen.push(loaded.status === 'loaded' ? loaded.record.saveState : loaded.status);
  });
  for (const listener of listeners) {
    listener({ key: scheduleDraftKey('SYN-JOB-2'), newValue: '{}' });
    listener({ key: scheduleDraftKey('SYN-JOB-1'), newValue: JSON.stringify({ version: 1, record: edited() }) });
  }
  assert.deepEqual(seen, ['local']);
});

/** A fake `schedule.save` / `schedule.read` server. */
function fakeServer(start: { revision: number; document: ScheduleDocument }) {
  const state: ServerSchedule = { ...start, history: [] };
  const saves: string[] = [];
  const transport: ScheduleTransport = {
    async save(request): Promise<ScheduleSaveAnswer> {
      saves.push(request.requestId);
      const seen = state.history.find((entry) => entry.requestId === request.requestId);
      if (seen) return { kind: 'accepted', requestId: request.requestId, revision: seen.revision, schedule: state.document };
      if (request.baseRevision !== state.revision) return { kind: 'conflict', serverRevision: state.revision, serverDocument: state.document };
      state.revision += 1;
      state.document = structuredClone(request.schedule);
      state.history.push({ requestId: request.requestId, revision: state.revision });
      return { kind: 'accepted', requestId: request.requestId, revision: state.revision, schedule: state.document };
    },
    async read() {
      return structuredClone(state);
    },
  };
  return { state, saves, transport };
}

test('regression: a save lands, the page closes before the answer, and the reloaded device converges without resending', async () => {
  const { backing } = mapStorage();
  const server = fakeServer({ revision: 1, document: base });
  const newId = ids();
  let record = markSending(editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, newId));
  createScheduleDraftStorage(backing).save(record);
  // The request reached the server, but the page closed before the answer.
  const request = nextSave({ ...record, saveState: 'local' })!;
  await server.transport.save({ jobId: 'SYN-JOB-1', ...request });

  const storage = createScheduleDraftStorage(backing);
  const reloaded = storage.load('SYN-JOB-1');
  assert.equal(reloaded.status, 'loaded');
  record = (reloaded as { record: LocalSchedule }).record;
  assert.equal(record.saveState, 'uncertain');
  const access = {
    get: () => record,
    set: (next: LocalSchedule) => {
      storage.save(next);
      record = next;
    },
  };
  assert.equal(await syncScheduleOnce(access, server.transport, { retryScheduled: true, newId }), 'checked');
  assert.equal(record.saveState, 'synced');
  assert.equal(record.baseRevision, 2);
  assert.deepEqual(server.saves, ['req-1'], 'the save was not sent a second time');
  assert.equal(await syncScheduleOnce(access, server.transport, { retryScheduled: true, newId }), 'idle');
  assert.equal((storage.load('SYN-JOB-1') as { record: LocalSchedule }).record.saveState, 'synced');
});

test('a lost answer becomes uncertain; the next pass reads first and resends the same request only when it did not land', async () => {
  const server = fakeServer({ revision: 1, document: base });
  const newId = ids();
  let record = editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, newId);
  const access = { get: () => record, set: (next: LocalSchedule) => void (record = next) };
  const failing: ScheduleTransport = { ...server.transport, save: async () => Promise.reject(new Error('timeout')) };
  assert.equal(await syncScheduleOnce(access, failing, { retryScheduled: true, newId }), 'unknown');
  assert.equal(record.saveState, 'uncertain');
  assert.equal(record.retryScheduled, true);
  assert.equal(await syncScheduleOnce(access, server.transport, { retryScheduled: true, newId }), 'checked');
  assert.equal(record.saveState, 'local');
  assert.equal(await syncScheduleOnce(access, server.transport, { retryScheduled: true, newId }), 'sent');
  assert.deepEqual(server.saves, ['req-1']);
  assert.equal(record.saveState, 'synced');
});

test('a conflict waits for the person, then Keep my copy sends a new save on the server revision', async () => {
  const server = fakeServer({ revision: 1, document: base });
  server.state.revision = 2; // someone else saved
  const newId = ids();
  let record = editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, newId);
  const access = { get: () => record, set: (next: LocalSchedule) => void (record = next) };
  await syncScheduleOnce(access, server.transport, { retryScheduled: true, newId });
  assert.equal(record.saveState, 'conflict');
  assert.equal(await syncScheduleOnce(access, server.transport, { retryScheduled: true, newId }), 'idle', 'nothing is sent until the person chooses');
  record = keepDeviceCopy(record, newId);
  await syncScheduleOnce(access, server.transport, { retryScheduled: true, newId });
  assert.equal(record.saveState, 'synced');
  assert.equal(record.baseRevision, 3);
});

test('regression: a damaged draft that cannot be copied aside is left in place, never overwritten, and reported truthfully', () => {
  const { values, backing } = mapStorage();
  const key = scheduleDraftKey('SYN-JOB-1');
  values.set(key, 'not json');
  let full = true;
  const guarded: KeyValueStorage = {
    getItem: (k) => backing.getItem(k),
    // Storage is full: any new key fails; rewriting an existing key would succeed (and destroy the damaged entry).
    setItem: (k, v) => {
      if (full && !values.has(k)) throw new Error('QuotaExceededError');
      backing.setItem(k, v);
    },
    removeItem: (k) => backing.removeItem(k),
  };
  const storage = createScheduleDraftStorage(guarded, { now: () => 'T1' });
  const opened = openScheduleDraft(storage, 'SYN-JOB-1', { revision: 1, document: base });
  assert.deepEqual(opened.loaded, { status: 'damaged', movedTo: null });
  assert.equal(opened.notice!.tone, 'warning');
  assert.match(opened.notice!.text, /could not be copied aside/);
  assert.doesNotMatch(opened.notice!.text, /It was set aside/);
  // The server copy is shown, but it is not written over the damaged entry.
  assert.equal(opened.record!.baseRevision, 1);
  assert.equal(opened.persisted, false);
  assert.equal(values.get(key), 'not json');
  assert.equal(storage.save(edited()), false);
  storage.remove('SYN-JOB-1');
  assert.equal(values.get(key), 'not json', 'remove keeps it too');
  // Once there is room, the next save sets it aside first, then writes.
  full = false;
  assert.equal(storage.save(edited()), true);
  assert.equal(values.get(`${key}.unreadable.T1`), 'not json');
  assert.equal(storage.load('SYN-JOB-1').status, 'loaded');

  // When it was set aside, the notice says so.
  const other = mapStorage();
  other.values.set(key, 'not json');
  const moved = openScheduleDraft(createScheduleDraftStorage(other.backing, { now: () => 'T2' }), 'SYN-JOB-1', { revision: 1, document: base });
  assert.match(moved.notice!.text, /It was set aside, not deleted/);
});
