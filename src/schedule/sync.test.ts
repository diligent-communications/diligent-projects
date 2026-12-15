import assert from 'node:assert/strict';
import test from 'node:test';
import { applyScheduleEdit } from './engine.ts';
import { taskById, type ScheduleDocument } from './model.ts';
import {
  adoptNewerServer,
  applySaveRefused,
  editLocal,
  localFromServer,
  markSending,
  type LocalSchedule,
  type ServerSchedule,
} from './offline-draft.ts';
import { createScheduleDraftStorage, type KeyValueStorage } from './storage.ts';
import { httpScheduleTransport } from './http-transport.ts';
import { createScheduleSyncController, openScheduleDraft, queueScheduleStart, readWhenMissing, retryDelaysMs, sendScheduleStart, syncScheduleOnce, type ScheduleSaveAnswer, type ScheduleStartRequest, type ScheduleTransport, type Timers } from './sync.ts';
import { scheduleTemplates, startFromTemplate } from './templates.ts';
import {
  getHostedRuntimeStatus,
  HostedAuthRequiredError,
  resetHostedSessionForTests,
} from '../ui/hosted-session.ts';

const base = startFromTemplate(scheduleTemplates[0]!, 'SYN-JOB-1', '2027-03-01');

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function ids() {
  let next = 0;
  return () => `req-${++next}`;
}

/** Timers the test fires by hand, with a clock that jumps to each timer's due time. */
function manualTimers(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const pending = new Map<number, { run: () => void; at: number; ms: number }>();
  const timers: Timers = {
    setTimeout: (run, ms) => {
      seq += 1;
      pending.set(seq, { run, at: now + ms, ms });
      return seq;
    },
    clearTimeout: (handle) => void pending.delete(handle as number),
    now: () => now,
  };
  return {
    timers,
    delays: () => [...pending.values()].map((entry) => entry.ms),
    advance: (ms: number) => void (now += ms),
    async fireNext() {
      const [id, entry] = [...pending.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
      pending.delete(id);
      now = Math.max(now, entry.at);
      entry.run();
      await flush();
    },
  };
}

/** A fake `schedule.save` / `schedule.read` server that counts calls. */
function fakeServer(start: { revision: number; document: ScheduleDocument }) {
  const state: ServerSchedule = { ...start, history: [] };
  const calls = { reads: 0, saves: 0 };
  const transport: ScheduleTransport = {
    async save(request): Promise<ScheduleSaveAnswer> {
      calls.saves += 1;
      const seen = state.history.find((entry) => entry.requestId === request.requestId);
      if (seen) return { kind: 'accepted', requestId: request.requestId, revision: seen.revision, schedule: state.document };
      if (request.baseRevision !== state.revision) return { kind: 'conflict', serverRevision: state.revision, serverDocument: state.document };
      state.revision += 1;
      state.document = structuredClone(request.schedule);
      state.history.push({ requestId: request.requestId, revision: state.revision });
      return { kind: 'accepted', requestId: request.requestId, revision: state.revision, schedule: state.document };
    },
    async read() {
      calls.reads += 1;
      return structuredClone(state);
    },
  };
  return { state, calls, transport };
}

/** A holder like the workspace's ref: counts every record it is handed. */
function holder(initial: LocalSchedule | null) {
  const box = { record: initial, sets: 0 };
  return {
    box,
    access: {
      get: () => box.record,
      set: (next: LocalSchedule) => {
        box.sets += 1;
        box.record = next;
      },
    },
  };
}

function uncertainRecord() {
  const newId = ids();
  const edited = editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, newId);
  return { ...markSending(edited, 0), saveState: 'uncertain' as const, retryScheduled: false };
}

test('confirmation feedback follows a single settled receipt, including a lost reply found by Check now', async () => {
  for (const loseReply of [false, true]) {
    const clock = manualTimers();
    const server = fakeServer({ revision: 1, document: base });
    const edited = editLocal(localFromServer(base.jobId, server.state), { kind: 'setConfirmed', taskId: 'slab', confirmed: true }, ids());
    const { box, access } = holder(edited);
    const firstSends: Array<{ jobId: string; requestId: string; document: ScheduleDocument }> = [];
    const receipts: Array<{ jobId: string; requestId: string; revision: number }> = [];
    const sync = createScheduleSyncController(access, {
      ...server.transport,
      async save(request) {
        const answer = await server.transport.save(request);
        if (loseReply) throw new Error('The reply was lost after the save');
        return answer;
      },
    }, {
      timers: clock.timers,
      onFirstSend: (attempt) => firstSends.push(attempt),
      onSaved: (receipt) => receipts.push(receipt),
    });

    sync.kick();
    await flush();
    if (loseReply) {
      assert.equal(box.record?.saveState, 'uncertain');
      assert.deepEqual(receipts, []);
      await sync.checkNow();
    }
    assert.equal(box.record?.saveState, 'synced');
    assert.equal(firstSends.length, 1);
    assert.equal(firstSends[0]!.document, edited.document);
    assert.equal(firstSends[0]!.requestId, edited.pending!.requestId);
    assert.deepEqual(receipts, [{ jobId: base.jobId, requestId: edited.pending!.requestId, revision: 2 }]);
    assert.equal(server.calls.saves, 1);
    assert.equal(server.calls.reads, loseReply ? 1 : 0);
    assert.equal(server.state.history.length, 1);
    await sync.checkNow();
    assert.equal(receipts.length, 1, 'a refresh must not replay the receipt');
    sync.dispose();
  }
});

test('a receipt for a different job cannot produce confirmation feedback', async () => {
  for (const loseReply of [false, true]) {
    const server = fakeServer({ revision: 1, document: base });
    const edited = editLocal(localFromServer(base.jobId, server.state), { kind: 'setConfirmed', taskId: 'slab', confirmed: true }, ids());
    const { access } = holder(edited);
    const sync = createScheduleSyncController(access, {
      ...server.transport,
      async save(request) {
        const answer = await server.transport.save(request);
        server.state.document = { ...server.state.document, jobId: 'SYN-WRONG-JOB' };
        if (loseReply) throw new Error('The reply was lost');
        assert.equal(answer.kind, 'accepted');
        return { ...answer, schedule: server.state.document };
      },
    }, { timers: manualTimers().timers, onSaved: () => assert.fail('a different job cannot own this receipt') });
    sync.kick();
    await flush();
    if (loseReply) await sync.checkNow();
    assert.equal(server.calls.saves, 1);
    assert.equal(server.calls.reads, loseReply ? 1 : 0);
    sync.dispose();
  }
});

test('confirmation receipts are suppressed when a newer server revision wins or the owning screen closes', async () => {
  for (const ends of ['newer revision', 'closed screen']) {
    const server = fakeServer({ revision: 1, document: base });
    const edited = editLocal(localFromServer(base.jobId, server.state), { kind: 'setConfirmed', taskId: 'slab', confirmed: true }, ids());
    const { box, access } = holder(edited);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const sync = createScheduleSyncController(access, {
      ...server.transport,
      async save(request) {
        const result = await server.transport.save(request);
        await gate;
        if (ends === 'newer revision') throw new Error('The reply was lost');
        return result;
      },
    }, { timers: manualTimers().timers, onSaved: () => assert.fail('stale save feedback') });

    sync.kick();
    await flush();
    assert.equal(box.record?.saveState, 'sending');
    if (ends === 'closed screen') sync.dispose();
    else {
      server.state.revision = 3;
      server.state.document = base;
    }
    release();
    await flush();
    if (ends === 'newer revision') {
      await sync.checkNow();
      assert.equal(box.record?.baseRevision, 3);
      assert.equal(taskById(box.record!.document, 'slab').confirmed, false);
    } else {
      assert.equal(box.record?.saveState, 'sending', 'a disposed controller leaves reconciliation to its successor');
    }
    assert.equal(server.calls.saves, 1);
    sync.dispose();
  }
});

test('regression: a failed read does not spin; it backs off 2s, 4s, 8s, then every 15s', async () => {
  const clock = manualTimers();
  const server = fakeServer({ revision: 1, document: base });
  let apiDown = true;
  const down: ScheduleTransport = {
    ...server.transport,
    read: async (jobId) => {
      if (!apiDown) return server.transport.read(jobId);
      server.calls.reads += 1;
      throw new Error('local API down');
    },
  };
  const { box, access } = holder(uncertainRecord());
  const sync = createScheduleSyncController(access, down, { timers: clock.timers });

  sync.kick();
  await flush();
  assert.equal(server.calls.reads, 1);
  assert.equal(box.record!.retryScheduled, true, '"will retry" is shown because a timer is set');
  assert.equal(sync.retryPending(), true);
  assert.deepEqual(clock.delays(), [2_000]);
  const setsAfterFirst = box.sets;

  // The screen re-runs its effect on every record change; with a timer waiting, nothing more is read.
  for (let i = 0; i < 50; i += 1) sync.kick();
  await flush();
  assert.equal(server.calls.reads, 1, 'no tight loop');

  const seen: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    await clock.fireNext();
    seen.push(...clock.delays());
  }
  assert.equal(server.calls.reads, 6, 'one read per timer');
  assert.deepEqual(seen, [4_000, 8_000, 15_000, 15_000, 15_000]);
  assert.deepEqual(retryDelaysMs, [2_000, 4_000, 8_000, 15_000]);
  assert.equal(box.sets, setsAfterFirst, 'an unchanged failed read hands the screen no new record');

  // The local API comes back with no browser online event: Check now runs at once, without waiting 15s.
  apiDown = false;
  await sync.checkNow();
  assert.equal(server.calls.reads, 7);
  assert.equal(box.record!.saveState, 'synced');
  assert.deepEqual(clock.delays(), [], 'nothing left to retry');

  sync.dispose();
  assert.equal(sync.retryPending(), false, 'unmount clears the timer');
});

test('regression: failed saves with working reads retry once per timer, never back to back', async () => {
  const clock = manualTimers();
  const server = fakeServer({ revision: 1, document: base });
  const flaky: ScheduleTransport = {
    ...server.transport,
    save: async () => {
      server.calls.saves += 1;
      throw new Error('timeout');
    },
  };
  const record = editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, ids());
  const { box, access } = holder(record);
  const sync = createScheduleSyncController(access, flaky, { timers: clock.timers });
  sync.kick();
  await flush();
  assert.deepEqual([server.calls.saves, server.calls.reads], [1, 0]);
  assert.equal(box.record!.saveState, 'uncertain');
  for (let i = 0; i < 4; i += 1) await clock.fireNext();
  // Each timer: read (still on the same base revision, so resend the same request), the resend fails, wait again.
  assert.deepEqual([server.calls.saves, server.calls.reads], [5, 4]);
  assert.deepEqual(clock.delays(), [15_000]);
  sync.dispose();
});

test('regression: a synced device copy adopts a newer saved revision on reload and on reconnect; unsent edits are kept', async () => {
  const values = new Map<string, string>();
  const backing: KeyValueStorage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value), removeItem: (key) => void values.delete(key) };
  // Synced at revision 2 on this device.
  const revision2 = applyScheduleEdit(base, { kind: 'setDuration', taskId: 'framing', durationDays: 9 });
  createScheduleDraftStorage(backing).save(localFromServer('SYN-JOB-1', { revision: 2, document: revision2 }));
  // An agent saves revisions 3 to 5.
  let agent = revision2;
  for (const days of [10, 11, 12]) agent = applyScheduleEdit(agent, { kind: 'setDuration', taskId: 'framing', durationDays: days });
  const revision5 = { revision: 5, document: agent };

  // Reload: the host passes revision 5.
  const loaded = createScheduleDraftStorage(backing).load('SYN-JOB-1');
  assert.equal(loaded.status, 'loaded');
  const stored = (loaded as { record: LocalSchedule }).record;
  const adopted = adoptNewerServer(stored, 'SYN-JOB-1', revision5)!;
  assert.equal(adopted.baseRevision, 5);
  assert.equal(taskById(adopted.document, 'framing').durationDays, 12);
  assert.equal(adopted.saveState, 'synced');
  // An older or equal revision changes nothing.
  assert.equal(adoptNewerServer(adopted, 'SYN-JOB-1', { revision: 4, document: revision2 }), adopted);
  // Unsent edits are never replaced.
  const unsent = editLocal(stored, { kind: 'setDuration', taskId: 'roofing', durationDays: 4 }, ids());
  assert.equal(adoptNewerServer(unsent, 'SYN-JOB-1', revision5), unsent);
  for (const state of ['uncertain', 'conflict', 'refused', 'sending'] as const) {
    const record = { ...unsent, saveState: state };
    assert.equal(adoptNewerServer(record, 'SYN-JOB-1', revision5), record, state);
  }

  // Reconnect without a new prop: the controller reads and adopts.
  const server = fakeServer(revision5);
  const { box, access } = holder(stored);
  const sync = createScheduleSyncController(access, server.transport, { timers: manualTimers().timers });
  await sync.checkNow();
  assert.equal(box.record!.baseRevision, 5);
  assert.equal(taskById(box.record!.document, 'framing').durationDays, 12);
  assert.equal(server.calls.saves, 0);

  // With unsent edits, reconnect sends them; the stale base is caught as a conflict, never an overwrite.
  const edits = holder(unsent);
  const sync2 = createScheduleSyncController(edits.access, server.transport, { timers: manualTimers().timers });
  await sync2.checkNow();
  assert.equal(edits.box.record!.saveState, 'conflict');
  assert.equal(server.state.revision, 5);
});

test('regression: a sibling tab left on "Sending…" by a closed tab recovers after the lease and checks the server', async () => {
  const clock = manualTimers();
  const server = fakeServer({ revision: 1, document: base });
  const newId = ids();
  const edited = editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, newId);
  // The other tab marked it sending and then closed before the request left.
  const { box, access } = holder(markSending(edited, clock.timers.now()));
  const sync = createScheduleSyncController(access, server.transport, { timers: clock.timers, leaseMs: 30_000, newId });
  sync.kick();
  await flush();
  assert.equal(box.record!.saveState, 'sending');
  assert.deepEqual(clock.delays(), [30_000], 'a lease timer, not a send');
  await clock.fireNext();
  // Recovered to uncertain, read, found not landed on the same base, resent with the same requestId, saved.
  assert.equal(box.record!.saveState, 'synced');
  assert.equal(box.record!.baseRevision, 2);
  assert.deepEqual(server.state.history.map((entry) => entry.requestId), ['req-1']);

  // Check now takes over at once, without waiting out the lease.
  const second = holder(markSending(edited, clock.timers.now()));
  const server2 = fakeServer({ revision: 1, document: base });
  const sync2 = createScheduleSyncController(second.access, server2.transport, { timers: manualTimers().timers, newId });
  await sync2.checkNow({ takeOverSending: true });
  assert.equal(second.box.record!.saveState, 'synced');
  sync.dispose();
  sync2.dispose();
});

test('a refused save can be dropped for the saved copy', async () => {
  const { useServerAfterRefusal } = await import('./offline-draft.ts');
  const edited = editLocal(localFromServer('SYN-JOB-1', { revision: 3, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, ids());
  const refused = applySaveRefused(markSending(edited, 0), edited.pending!.requestId, { code: 'invalid_schedule', message: 'Bad input.' });
  const saved = useServerAfterRefusal(refused, { revision: 4, document: base })!;
  assert.deepEqual([saved.saveState, saved.baseRevision, saved.pending, saved.refusal], ['synced', 4, null, null]);
  assert.equal(taskById(saved.document, 'slab').durationDays, taskById(base, 'slab').durationDays);
  // A refused create: nothing is saved, so the device drops its schedule.
  assert.equal(useServerAfterRefusal(refused, null), null);
  // Only from a refusal.
  assert.equal(useServerAfterRefusal(edited, null), edited);
});

test('regression: leaving Schedule while a save is in flight, then editing on the next mount, never loses the edit to the late failure', async () => {
  const storage = createScheduleDraftStorage(null);
  const newId = ids();
  const first = editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, newId);
  storage.save(first);
  // The first mount's controller writes through to storage, like the workspace's setRecord.
  let mountOne: LocalSchedule | null = first;
  let failSave: (error: Error) => void = () => {};
  const hanging: ScheduleTransport = {
    save: () => new Promise<ScheduleSaveAnswer>((_resolve, reject) => (failSave = reject)),
    read: () => Promise.reject(new Error('offline')),
  };
  const sync = createScheduleSyncController(
    { get: () => mountOne, set: (next) => { mountOne = next; storage.save(next); } },
    hanging,
    { timers: manualTimers().timers, newId },
  );
  sync.kick();
  await flush();
  assert.equal(mountOne!.saveState, 'sending');
  // Leave Schedule: the screen unmounts.
  sync.dispose();

  // Come back: the stored `sending` loads as uncertain; edit while offline.
  const loaded = storage.load('SYN-JOB-1');
  assert.equal(loaded.status, 'loaded');
  const remounted = loaded.status === 'loaded' ? loaded.record : null;
  assert.equal(remounted!.saveState, 'uncertain');
  const edited = editLocal(remounted!, { kind: 'setDuration', taskId: 'roofing', durationDays: 7 }, newId);
  storage.save(edited);

  // The old request finally fails. Nothing from the disposed controller reaches storage.
  failSave(new Error('timeout'));
  await flush();
  await flush();
  const after = storage.load('SYN-JOB-1');
  assert.equal(after.status, 'loaded');
  const kept = after.status === 'loaded' ? after.record : null;
  assert.equal(taskById(kept!.document, 'roofing').durationDays, 7, 'the newer edit is kept');
  assert.equal(kept!.saveState, 'uncertain', 'still checked before anything is sent again');
});

test('regression: a schedule only viewed online is kept on the device and opens after an offline reload', async () => {
  const values = new Map<string, string>();
  const backing: KeyValueStorage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value), removeItem: (key) => void values.delete(key) };
  const revision3 = applyScheduleEdit(base, { kind: 'setDuration', taskId: 'framing', durationDays: 7 });

  // View online, make no edit.
  const online = openScheduleDraft(createScheduleDraftStorage(backing), 'SYN-JOB-1', { revision: 3, document: revision3 });
  assert.equal(online.record!.baseRevision, 3);
  assert.equal(online.persisted, true);
  assert.equal(online.knownEmpty, false);

  // Go offline and reload: the host could not read the server.
  const offline = openScheduleDraft(createScheduleDraftStorage(backing), 'SYN-JOB-1', null, 'unknown');
  assert.equal(offline.loaded.status, 'loaded');
  assert.equal(offline.record!.baseRevision, 3);
  assert.equal(offline.record!.saveState, 'synced');
  assert.equal(taskById(offline.record!.document, 'framing').durationDays, 7);
  assert.equal(offline.notice, null);

  // A newer saved revision over an older synced device copy is stored too, so an offline reload does not go back.
  const revision4 = applyScheduleEdit(revision3, { kind: 'setDuration', taskId: 'framing', durationDays: 8 });
  const newer = openScheduleDraft(createScheduleDraftStorage(backing), 'SYN-JOB-1', { revision: 4, document: revision4 });
  assert.equal(newer.record!.baseRevision, 4);
  const again = openScheduleDraft(createScheduleDraftStorage(backing), 'SYN-JOB-1', null, 'unknown');
  assert.equal(again.record!.baseRevision, 4);
  assert.equal(taskById(again.record!.document, 'framing').durationDays, 8);
});

test('regression: with nothing on the device, an unreachable server is unknown, not "no schedule", and reconnect reads it', async () => {
  const storage = createScheduleDraftStorage(mapBacking());
  // Unreachable: not known to be empty, so Start schedule is not offered.
  const unknown = openScheduleDraft(storage, 'SYN-JOB-1', null, 'unknown');
  assert.equal(unknown.record, null);
  assert.equal(unknown.knownEmpty, false);
  // A server prop is ignored while its state is unknown.
  assert.equal(openScheduleDraft(createScheduleDraftStorage(mapBacking()), 'SYN-JOB-1', { revision: 2, document: base }, 'unknown').record, null);
  // The host read the server and the job has none: known empty (the default stays backward compatible).
  assert.equal(openScheduleDraft(createScheduleDraftStorage(mapBacking()), 'SYN-JOB-1', null).knownEmpty, true);

  const server = fakeServer({ revision: 2, document: base });
  const { box, access } = holder(null);
  let reachable = false;
  const flaky: ScheduleTransport = {
    save: server.transport.save,
    read: async (jobId) => {
      if (!reachable) throw new Error('offline');
      return server.transport.read(jobId);
    },
  };
  assert.equal(await readWhenMissing(access, 'SYN-JOB-1', flaky), 'unreachable');
  assert.equal(box.record, null);
  reachable = true;
  assert.equal(await readWhenMissing(access, 'SYN-JOB-1', flaky), 'found');
  assert.equal(box.record!.baseRevision, 2);
  assert.equal(box.record!.saveState, 'synced');
  assert.equal(await readWhenMissing(access, 'SYN-JOB-1', flaky), 'present');
  const empty: ScheduleTransport = { save: server.transport.save, read: async () => null };
  assert.equal(await readWhenMissing(holder(null).access, 'SYN-JOB-1', empty), 'none');
});

function mapBacking(): KeyValueStorage {
  const values = new Map<string, string>();
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value), removeItem: (key) => void values.delete(key) };
}

test('an offline or unanswered start survives reload and saves later task edits against its revision', async () => {
  const request = { jobId: base.jobId, requestId: 'start-c3', templateId: base.templateId, anchorDate: base.anchorDate! };
  for (const alreadySaved of [false, true]) {
    const draft = editLocal(queueScheduleStart(request), { kind: 'setComplete', taskId: 'excavation', complete: true });
    const values = new Map<string, string>();
    const storage = createScheduleDraftStorage({
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => { values.set(key, value); },
      removeItem: (key) => { values.delete(key); },
    });
    assert.equal(storage.save(draft), true);
    const loaded = storage.load(request.jobId);
    assert.equal(loaded.status, 'loaded');
    const { box, access } = holder(loaded.record);
    const network = fakeServer({ revision: alreadySaved ? 1 : 0, document: base });
    const sent: string[] = [];
    const transport: ScheduleTransport = {
      ...network.transport,
      async save(save) {
        sent.push('save');
        assert.equal(save.baseRevision, 1);
        assert.notEqual(save.requestId, request.requestId);
        assert.equal(taskById(save.schedule, 'excavation').complete, true);
        return network.transport.save(save);
      },
    };
    const options = {
      retryScheduled: true,
      newId: () => 'next-task-edit',
      start: async (input: ScheduleStartRequest) => {
        sent.push('start');
        assert.deepEqual(input, request);
        if (!alreadySaved) network.state.revision = 1;
        return { kind: 'accepted' as const, requestId: input.requestId, revision: 1, schedule: base };
      },
    };
    const stepAccess = { ...access, get: () => box.record! };
    await syncScheduleOnce(stepAccess, { ...transport, read: async () => { throw new Error('offline'); } }, options);
    assert.deepEqual(sent, []);
    await syncScheduleOnce(stepAccess, transport, options);
    assert.deepEqual(sent, ['start']);
    assert.equal(box.record?.baseRevision, 1);
    await syncScheduleOnce(stepAccess, transport, options);
    assert.deepEqual(sent, ['start', 'save']);
    assert.equal(box.record?.saveState, 'synced');
    assert.equal(box.record?.baseRevision, 2);
    assert.equal(taskById(network.state.document, 'excavation').complete, true);
  }
});

test('a queued create encountering an existing schedule keeps both copies', async () => {
  const draft = queueScheduleStart({ jobId: base.jobId, templateId: base.templateId, requestId: 'start-late' });
  const { box, access } = holder(draft);
  const network = fakeServer({ revision: 1, document: base });
  await syncScheduleOnce({ ...access, get: () => box.record! }, network.transport, {
    retryScheduled: true,
    start: async () => ({ kind: 'refused', code: 'schedule_exists', message: 'Already exists' }),
  });
  assert.equal(box.record?.saveState, 'conflict');
  assert.equal(box.record?.document.anchorDate, null);
  assert.deepEqual(box.record?.conflict?.serverDocument, base);
  assert.equal(network.calls.saves, 0);
});

// ---------------------------------------------------------------------------------------------------------------
// 423 schedule_save_busy: Windows still held schedules.json and the server committed nothing

/**
 * The local API's schedule operations over HTTP, as the app reaches them. `refuse` answers the next save or start with
 * the given status and code instead of committing it. Every call is logged with its requestId and body.
 */
function httpServer(start: { revision: number; document: ScheduleDocument } | null) {
  let saved = start ? { revision: start.revision, document: structuredClone(start.document), history: [] as { requestId: string; revision: number }[] } : null;
  const log: { name: string; requestId?: string; body?: string }[] = [];
  const refuse: { status: number; code: string }[] = [];
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const name = String(url).replace('/api/operations/', '');
    const { input } = JSON.parse(String(init?.body)) as { input: Record<string, unknown> };
    log.push({ name, requestId: input.requestId as string | undefined, body: name === 'schedule.read' ? undefined : JSON.stringify(input) });
    if (name === 'schedule.read') {
      if (!saved) return answer(404, { ok: false, operation: name, error: { code: 'unknown_schedule', message: 'No schedule.' } });
      return answer(200, { ok: true, operation: name, result: { revision: saved.revision, schedule: saved.document, history: saved.history } });
    }
    const refusal = refuse.shift();
    if (refusal) return answer(refusal.status, { ok: false, operation: name, error: { code: refusal.code, message: 'Send the same request again shortly.', details: { jobId: input.jobId } } });
    const requestId = input.requestId as string;
    const seen = saved?.history.find((entry) => entry.requestId === requestId);
    if (seen && saved) return answer(200, { ok: true, operation: name, result: { requestId, revision: seen.revision, schedule: saved.document, history: { requestId, revision: seen.revision } } });
    if (name === 'schedule.start') {
      if (saved) return answer(409, { ok: false, operation: name, error: { code: 'schedule_exists', message: 'Exists.' } });
      const document = startFromTemplate(scheduleTemplates[0]!, input.jobId as string, (input.anchorDate as string | undefined) ?? null);
      saved = { revision: 1, document, history: [{ requestId, revision: 1 }] };
      return answer(200, { ok: true, operation: name, result: { requestId, revision: 1, schedule: document, history: { requestId, revision: 1 } } });
    }
    if (!saved || input.baseRevision !== saved.revision) {
      return answer(409, { ok: false, operation: name, error: { code: 'stale_base_revision', message: 'Stale.' } });
    }
    saved.revision += 1;
    saved.document = structuredClone(input.schedule as ScheduleDocument);
    saved.history.push({ requestId, revision: saved.revision });
    return answer(200, { ok: true, operation: name, result: { requestId, revision: saved.revision, schedule: saved.document, history: { requestId, revision: saved.revision } } });
  }) as typeof fetch;
  return { fetcher, log, refuse, saved: () => saved };
}

test('an offline save answered 423 schedule_save_busy reads the server first, resends the same requestId and frozen body, and keeps later edits', async () => {
  const server = httpServer({ revision: 1, document: base });
  const transport = httpScheduleTransport(server.fetcher);
  const newId = ids();
  const edited = editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, newId);
  const { box, access } = holder(edited);
  const step = () => syncScheduleOnce({ ...access, get: () => box.record! }, transport, { retryScheduled: true, newId });

  server.refuse.push({ status: 423, code: 'schedule_save_busy' });
  assert.equal(await step(), 'unknown');
  assert.equal(box.record?.saveState, 'uncertain');
  assert.equal(box.record?.retryScheduled, true);
  assert.equal(box.record?.refusal, null);
  const frozen = box.record!.pending!;
  // An edit made while the outcome is open stays on the device and is not folded into the sent body.
  access.set(editLocal(box.record!, { kind: 'rename', taskId: 'framing', name: 'Synthetic framing' }, newId));
  assert.deepEqual(box.record?.pending, frozen);

  assert.equal(await step(), 'checked');
  assert.equal(box.record?.pending?.requestId, frozen.requestId);
  assert.equal(await step(), 'sent');
  const sends = server.log.filter((entry) => entry.name === 'schedule.save');
  assert.deepEqual(server.log.map((entry) => entry.name), ['schedule.save', 'schedule.read', 'schedule.save']);
  assert.deepEqual([sends[0]!.requestId, sends[1]!.requestId], [frozen.requestId, frozen.requestId]);
  assert.equal(sends[1]!.body, sends[0]!.body, 'the same frozen body');
  assert.equal(server.saved()?.revision, 2);

  // The later edit goes out as its own save on top of the saved revision.
  assert.equal(box.record?.saveState, 'local');
  assert.notEqual(box.record?.pending?.requestId, frozen.requestId);
  assert.equal(await step(), 'sent');
  assert.equal(box.record?.saveState, 'synced');
  assert.equal(server.saved()?.revision, 3);
  assert.equal(taskById(server.saved()!.document, 'framing').name, 'Synthetic framing');
  assert.equal(taskById(server.saved()!.document, 'slab').durationDays, 2);
});

test('any other 423 and an ordinary stale save keep their existing handling', async () => {
  for (const code of ['job_save_busy', 'attachment_publication_busy']) {
    const server = httpServer({ revision: 1, document: base });
    const record = editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, ids());
    const { box, access } = holder(record);
    server.refuse.push({ status: 423, code });
    assert.equal(await syncScheduleOnce({ ...access, get: () => box.record! }, httpScheduleTransport(server.fetcher), { retryScheduled: true }), 'sent');
    assert.deepEqual([box.record?.saveState, box.record?.refusal?.code], ['refused', code]);
    // schedule_save_busy under any status other than 423 is not this refusal either.
    server.refuse.push({ status: 400, code: 'schedule_save_busy' });
    const start = await sendScheduleStart({ jobId: 'SYN-JOB-2', requestId: 'start-400', templateId: base.templateId }, server.fetcher);
    assert.deepEqual([start.kind, start.kind === 'refused' ? start.code : null], ['refused', 'schedule_save_busy']);
    server.refuse.push({ status: 423, code });
    const other = await sendScheduleStart({ jobId: 'SYN-JOB-2', requestId: 'start-other', templateId: base.templateId }, server.fetcher);
    assert.deepEqual([other.kind, other.kind === 'refused' ? other.code : null], ['refused', code]);
  }
  const server = httpServer({ revision: 2, document: base });
  const record = editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, ids());
  const { box, access } = holder(record);
  assert.equal(await syncScheduleOnce({ ...access, get: () => box.record! }, httpScheduleTransport(server.fetcher), { retryScheduled: true }), 'sent');
  assert.deepEqual([box.record?.saveState, box.record?.conflict?.serverRevision], ['conflict', 2]);
});

test('a queued start answered 423 schedule_save_busy reads the server first, then sends the same start request', async () => {
  const request = { jobId: 'SYN-JOB-1', requestId: 'start-held', templateId: base.templateId, anchorDate: base.anchorDate! };
  const server = httpServer(null);
  const transport = httpScheduleTransport(server.fetcher);
  // The dialog's direct start sees no confirmation, as for a 5xx, so it never shows a refusal for a held save.
  server.refuse.push({ status: 423, code: 'schedule_save_busy' });
  await assert.rejects(sendScheduleStart(request, server.fetcher), /did not confirm the start/);

  const draft = editLocal(queueScheduleStart(request), { kind: 'setComplete', taskId: 'excavation', complete: true });
  const { box, access } = holder(draft);
  const options = { retryScheduled: true, newId: () => 'next-task-edit', start: (input: ScheduleStartRequest) => sendScheduleStart(input, server.fetcher) };
  const step = () => syncScheduleOnce({ ...access, get: () => box.record! }, transport, options);
  server.refuse.push({ status: 423, code: 'schedule_save_busy' });
  assert.equal(await step(), 'unknown');
  assert.equal(box.record?.saveState, 'uncertain');
  assert.equal(box.record?.pending?.requestId, request.requestId);
  assert.equal(server.saved(), null);

  assert.equal(await step(), 'sent');
  const starts = server.log.filter((entry) => entry.name === 'schedule.start');
  assert.deepEqual(server.log.map((entry) => entry.name), ['schedule.start', 'schedule.read', 'schedule.start', 'schedule.read', 'schedule.start']);
  assert.equal(new Set(starts.map((entry) => entry.body)).size, 1, 'every start sends the same request');
  assert.equal(server.saved()?.revision, 1);
  assert.equal(box.record?.baseRevision, 1);

  // The sheet edit made on the device goes out after the start, against its revision.
  assert.equal(await step(), 'sent');
  assert.equal(box.record?.saveState, 'synced');
  assert.equal(taskById(server.saved()!.document, 'excavation').complete, true);
});

test('explicit 501 operation_not_hosted_yet and 403 forbidden refuse cleanly; 401 unauthorized pauses hosted sync and preserves edits for resume', async () => {
  resetHostedSessionForTests();
  try {
    const server = httpServer({ revision: 1, document: base });
    const transport = httpScheduleTransport(server.fetcher);

    // 501 operation_not_hosted_yet on schedule.start returns an explicit refusal instead of throwing no-answer.
    server.refuse.push({ status: 501, code: 'operation_not_hosted_yet' });
    const startUnhosted = await sendScheduleStart({ jobId: 'SYN-JOB-1', requestId: 'start-501', templateId: base.templateId }, server.fetcher);
    assert.deepEqual([startUnhosted.kind, startUnhosted.kind === 'refused' ? startUnhosted.code : null], ['refused', 'operation_not_hosted_yet']);

    // 501 operation_not_hosted_yet on schedule.save settles as refused instead of entering an uncertain retry loop.
    server.refuse.push({ status: 501, code: 'operation_not_hosted_yet' });
    const record501 = editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 2 }, ids());
    const holder501 = holder(record501);
    assert.equal(await syncScheduleOnce({ ...holder501.access, get: () => holder501.box.record! }, transport, { retryScheduled: true }), 'sent');
    assert.deepEqual([holder501.box.record?.saveState, holder501.box.record?.refusal?.code], ['refused', 'operation_not_hosted_yet']);

    // 403 forbidden refuses cleanly without triggering hosted Access sign-in pause.
    server.refuse.push({ status: 403, code: 'forbidden' });
    const record403 = editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 4 }, ids());
    const holder403 = holder(record403);
    assert.equal(await syncScheduleOnce({ ...holder403.access, get: () => holder403.box.record! }, transport, { retryScheduled: true }), 'sent');
    assert.deepEqual([holder403.box.record?.saveState, holder403.box.record?.refusal?.code], ['refused', 'forbidden']);
    assert.equal(getHostedRuntimeStatus().kind, 'active');

    // 401 unauthorized on schedule.start throws HostedAuthRequiredError and signals auth_required.
    server.refuse.push({ status: 401, code: 'unauthorized' });
    await assert.rejects(
      sendScheduleStart({ jobId: 'SYN-JOB-1', requestId: 'start-401', templateId: base.templateId }, server.fetcher),
      (error: unknown) => error instanceof HostedAuthRequiredError && error.source === 'unauthorized',
    );
    assert.equal(getHostedRuntimeStatus().kind, 'auth_required');

    // 401 unauthorized on schedule.save pauses without refusal, preserves edits & requestId, and resumes cleanly after re-auth.
    resetHostedSessionForTests();
    server.refuse.push({ status: 401, code: 'unauthorized' });
    const record401 = editLocal(localFromServer('SYN-JOB-1', { revision: 1, document: base }), { kind: 'setDuration', taskId: 'slab', durationDays: 3 }, ids());
    const holder401 = holder(record401);
    const originalRequestId = record401.pending!.requestId;
    assert.equal(await syncScheduleOnce({ ...holder401.access, get: () => holder401.box.record! }, transport, { retryScheduled: true }), 'paused');
    assert.equal(holder401.box.record?.saveState, 'uncertain');
    assert.equal(holder401.box.record?.retryScheduled, false);
    assert.equal(holder401.box.record?.refusal, null);
    assert.equal(holder401.box.record?.pending?.requestId, originalRequestId);
    assert.equal(taskById(holder401.box.record!.document, 'slab').durationDays, 3);
    assert.equal(getHostedRuntimeStatus().kind, 'auth_required');

    // Once session is active again, check-then-retry sends the exact same requestId and commits cleanly.
    resetHostedSessionForTests();
    assert.equal(await syncScheduleOnce({ ...holder401.access, get: () => holder401.box.record! }, transport, { retryScheduled: true }), 'checked');
    assert.equal(holder401.box.record?.pending?.requestId, originalRequestId);
    assert.equal(await syncScheduleOnce({ ...holder401.access, get: () => holder401.box.record! }, transport, { retryScheduled: true }), 'sent');
    assert.equal(holder401.box.record?.saveState, 'synced');
    assert.equal(taskById(server.saved()!.document, 'slab').durationDays, 3);
  } finally {
    resetHostedSessionForTests();
  }
});
