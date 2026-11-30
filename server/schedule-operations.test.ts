import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ScheduleDocument } from '../src/schedule/model.ts';
import { runScheduleOperation, scheduleCatalogView, scheduleHttpStatus, scheduleOperations, type ScheduleOperationAnswer } from './schedule-operations.ts';
import { createScheduleStore, type ScheduleActor } from './schedule-store.ts';

const person: ScheduleActor = { kind: 'person' };
const agent: ScheduleActor = { kind: 'agent', label: 'synthetic-agent' };
const clock = { now: () => '2027-03-01T12:00:00.000Z', today: () => '2027-03-02' };

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'schedule-ops-'));
  const store = createScheduleStore(directory);
  const run = (name: string, input: unknown, actor: ScheduleActor = person) => runScheduleOperation(store, name, input, actor, clock);
  return { directory, store, run, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

type Accepted = {
  status: 'accepted';
  replayed: boolean;
  revision: number;
  latestRevision: number;
  schedule: ScheduleDocument;
  moves: { taskId: string; madeTentative: boolean; toStart: string | null }[];
  history: { revision: number; requestId: string; actor: ScheduleActor; operation: string; at: string };
  needsConfirmation: { taskId: string }[];
};

function ok(answer: ScheduleOperationAnswer): Accepted {
  assert.equal(answer.ok, true, answer.ok ? '' : JSON.stringify(answer.error));
  return (answer as { result: Accepted }).result;
}

function refused(answer: ScheduleOperationAnswer) {
  assert.equal(answer.ok, false, 'expected a refusal');
  return { ...(answer as { error: { code: string; message: string; details?: Record<string, unknown> } }).error, status: scheduleHttpStatus(answer) };
}

function task(result: Accepted, taskId: string) {
  return result.schedule.tasks.find((item) => item.taskId === taskId)!;
}

test('catalog descriptors are JSON-serializable and complete', () => {
  const view = scheduleCatalogView();
  assert.deepEqual(JSON.parse(JSON.stringify(view)), view);
  const names = view.map((operation) => operation.name);
  assert.equal(new Set(names).size, names.length);
  for (const operation of view) {
    assert.equal(operation.mcpTool, operation.name.replaceAll('.', '_'));
    assert.equal((operation.inputSchema as { additionalProperties: boolean }).additionalProperties, false);
    if (operation.revisioned) assert.ok((operation.inputSchema as { required: string[] }).required.includes('baseRevision'), operation.name);
  }
  for (const required of ['schedule.read', 'schedule.calendar', 'schedule.start', 'schedule.task.start', 'schedule.task.confirmation', 'schedule.task.link', 'schedule.save']) {
    assert.ok(names.includes(required), required);
  }
  const link = scheduleOperations.find((operation) => operation.name === 'schedule.task.link')!;
  assert.ok(link.input.required.includes('scheduleMode'));
});

test('start, move a confirmed task, and see it turn tentative with its contractor kept', () => {
  const { run, cleanup } = setup();
  try {
    const started = ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 'start-1', anchorDate: '2027-03-01' }));
    assert.equal(started.revision, 1);
    let current = ok(run('schedule.task.assign', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'r2', taskId: 'excavation', assignedContact: 'Sample Excavating Co' }));
    current = ok(run('schedule.task.confirmation', { jobId: 'SYN-JOB-1', baseRevision: 2, requestId: 'r3', taskId: 'excavation', status: 'confirmed' }));
    current = ok(run('schedule.task.confirmation', { jobId: 'SYN-JOB-1', baseRevision: 3, requestId: 'r4', taskId: 'footings', status: 'confirmed' }));
    assert.equal(task(current, 'excavation').confirmed, true);
    const moved = ok(run('schedule.task.start', { jobId: 'SYN-JOB-1', baseRevision: 4, requestId: 'r5', taskId: 'excavation', start: '2027-03-12' }, agent));
    const excavation = task(moved, 'excavation');
    assert.deepEqual([excavation.start, excavation.finish, excavation.assignedContact, excavation.confirmed, excavation.scheduleMode], ['2027-03-12', '2027-03-15', 'Sample Excavating Co', false, 'pinned']);
    // The downstream confirmed task moved and became tentative too.
    assert.equal(task(moved, 'footings').confirmed, false);
    assert.deepEqual(moved.moves.filter((move) => move.madeTentative).map((move) => move.taskId), ['excavation', 'footings']);
    assert.ok(moved.needsConfirmation.some((item) => item.taskId === 'excavation'));
    assert.deepEqual(moved.history, { revision: 5, requestId: 'r5', actor: agent, operation: 'schedule.task.start', at: clock.now() });
  } finally {
    cleanup();
  }
});

test('stale revision is refused with 409 and nothing changes; missing baseRevision is a precondition error', () => {
  const { run, store, cleanup } = setup();
  try {
    ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 'start-1', anchorDate: '2027-03-01' }));
    ok(run('schedule.task.duration', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'a', taskId: 'framing', durationDays: 10 }));
    const stale = refused(run('schedule.task.duration', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'b', taskId: 'framing', durationDays: 3 }));
    assert.equal(stale.code, 'stale_base_revision');
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.details, { baseRevision: 1, serverRevision: 2 });
    assert.equal(store.read('SYN-JOB-1')!.revision, 2);
    const missing = refused(run('schedule.task.duration', { jobId: 'SYN-JOB-1', requestId: 'c', taskId: 'framing', durationDays: 3 }));
    assert.equal(missing.code, 'base_revision_required');
    assert.equal(missing.status, 428);
    assert.match(missing.message, /Read the schedule first/);
  } finally {
    cleanup();
  }
});

test('idempotent replay returns the original result; a reused requestId with a different payload is refused', () => {
  const { run, store, cleanup } = setup();
  try {
    const first = ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 'start-1', anchorDate: '2027-03-01' }));
    const again = ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 'start-1', anchorDate: '2027-03-01' }));
    assert.equal(again.replayed, true);
    assert.deepEqual(again.schedule, first.schedule);
    assert.equal(refused(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 'start-2' })).code, 'schedule_exists');
    assert.equal(refused(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 'start-1', anchorDate: '2027-04-01' })).status, 409);

    const write = { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'w1', taskId: 'slab', durationDays: 2 };
    const applied = ok(run('schedule.task.duration', write));
    ok(run('schedule.task.duration', { jobId: 'SYN-JOB-1', baseRevision: 2, requestId: 'w2', taskId: 'slab', durationDays: 3 }));
    // Replaying the first write after a later one returns the first result and does not write again.
    const replay = ok(run('schedule.task.duration', write));
    assert.equal(replay.replayed, true);
    assert.equal(replay.revision, applied.revision);
    assert.equal(replay.latestRevision, 3);
    assert.equal(task(replay, 'slab').durationDays, 2);
    assert.equal(store.read('SYN-JOB-1')!.revision, 3);
    const mismatch = refused(run('schedule.task.duration', { ...write, durationDays: 9 }));
    assert.equal(mismatch.code, 'request_id_reused');
    assert.equal(mismatch.status, 409);
    // Same requestId from a different actor is a different request.
    assert.equal(refused(run('schedule.task.duration', write, agent)).code, 'request_id_reused');
  } finally {
    cleanup();
  }
});

test('link edits state scheduleMode explicitly; cycles are refused and nothing is written', () => {
  const { run, store, cleanup } = setup();
  try {
    ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 's', anchorDate: '2027-03-01' }));
    const pinned = ok(run('schedule.task.start', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'p', taskId: 'roofing', start: '2027-05-03' }, agent));
    const noMode = refused(run('schedule.task.link', { jobId: 'SYN-JOB-1', baseRevision: 2, requestId: 'l0', taskId: 'roofing', predecessorTaskId: 'framing', lagDays: 1 }, agent));
    assert.equal(noMode.code, 'invalid_input');
    assert.equal(noMode.details!.field, 'scheduleMode');
    const keep = ok(run('schedule.task.link', { jobId: 'SYN-JOB-1', baseRevision: 2, requestId: 'l1', taskId: 'roofing', predecessorTaskId: 'framing', lagDays: 1, scheduleMode: 'pinned' }, agent));
    assert.equal(task(keep, 'roofing').start, task(pinned, 'roofing').start);
    assert.equal(task(keep, 'roofing').scheduleMode, 'pinned');
    const follow = ok(run('schedule.task.link', { jobId: 'SYN-JOB-1', baseRevision: 3, requestId: 'l2', taskId: 'roofing', predecessorTaskId: 'framing', lagDays: 1, scheduleMode: 'dependency' }, agent));
    assert.equal(task(follow, 'roofing').scheduleMode, 'dependency');
    assert.equal(task(follow, 'roofing').pinnedStart, null);
    const cycle = refused(run('schedule.task.link', { jobId: 'SYN-JOB-1', baseRevision: 4, requestId: 'l3', taskId: 'site-layout', predecessorTaskId: 'slab', lagDays: 0, scheduleMode: 'dependency' }, agent));
    assert.equal(cycle.code, 'dependency_cycle');
    assert.equal(cycle.status, 409);
    assert.ok(Array.isArray(cycle.details!.cycle));
    assert.equal(store.read('SYN-JOB-1')!.revision, 4);
    // The refused requestId was not recorded, so it can be used for a valid change.
    ok(run('schedule.task.duration', { jobId: 'SYN-JOB-1', baseRevision: 4, requestId: 'l3', taskId: 'slab', durationDays: 2 }, agent));
  } finally {
    cleanup();
  }
});

test('calendar reads are read-only and show confirmed and tentative markers', () => {
  const { run, store, cleanup } = setup();
  try {
    ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 's', anchorDate: '2027-03-01' }));
    ok(run('schedule.task.confirmation', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'c', taskId: 'site-layout', status: 'confirmed' }));
    const before = JSON.stringify(store.read('SYN-JOB-1'));
    const calendar = ok(run('schedule.calendar', { jobId: 'SYN-JOB-1', month: '2027-03', date: '2027-03-02' })) as unknown as {
      label: string;
      today: string;
      weeks: { date: string; entries: { taskId: string; marker: string }[] }[][];
      day: { entries: { taskId: string; marker: string }[] };
    };
    assert.equal(calendar.label, 'March 2027');
    assert.equal(calendar.today, '2027-03-02');
    assert.deepEqual(calendar.weeks[0]![0]!.entries.map((entry) => entry.marker), ['confirmed']);
    assert.deepEqual(calendar.day.entries.map((entry) => [entry.taskId, entry.marker]), [['excavation', 'tentative']]);
    for (const month of ['2027-01', '2027-12', '2028-02']) ok(run('schedule.calendar', { jobId: 'SYN-JOB-1', month }));
    ok(run('schedule.calendar', { jobId: 'SYN-JOB-1' }));
    assert.equal(JSON.stringify(store.read('SYN-JOB-1')), before);
    assert.equal(refused(run('schedule.calendar', { jobId: 'SYN-JOB-1', month: '2027-13' })).code, 'invalid_input');
  } finally {
    cleanup();
  }
});

test('read returns actor history and earlier revisions', () => {
  const { run, cleanup } = setup();
  try {
    ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 's', anchorDate: '2027-03-01' }));
    ok(run('schedule.task.completion', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'd', taskId: 'site-layout', status: 'complete' }, agent));
    const read = ok(run('schedule.read', { jobId: 'SYN-JOB-1' })) as unknown as Accepted & { history: { actor: ScheduleActor; operation: string }[] };
    assert.deepEqual(read.history.map((entry) => [entry.actor.kind, entry.operation]), [['person', 'schedule.start'], ['agent', 'schedule.task.completion']]);
    const first = ok(run('schedule.read', { jobId: 'SYN-JOB-1', revision: 1 }));
    assert.equal(task(first, 'site-layout').complete, false);
    assert.equal(refused(run('schedule.read', { jobId: 'SYN-JOB-1', revision: 9 })).status, 404);
    assert.equal(refused(run('schedule.read', { jobId: 'SYN-JOB-404' })).code, 'unknown_schedule');
    assert.equal(refused(run('schedule.nope', {})).code, 'unknown_operation');
    assert.equal(refused(run('schedule.read', { jobId: 'SYN-JOB-1', extra: 1 })).code, 'invalid_input');
  } finally {
    cleanup();
  }
});

test('whole-schedule save validates, recalculates, and marks inconsistent confirmed dates tentative', () => {
  const { run, cleanup } = setup();
  try {
    const started = ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 's', anchorDate: '2027-03-01' }));
    const sent = structuredClone(started.schedule);
    const slab = sent.tasks.find((item) => item.taskId === 'slab')!;
    slab.confirmed = true;
    slab.assignedContact = 'Sample Concrete';
    slab.start = '2027-01-04'; // does not match its dependency
    const saved = ok(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'save-1', schedule: sent }));
    assert.equal(task(saved, 'slab').start, started.schedule.tasks.find((item) => item.taskId === 'slab')!.start);
    assert.equal(task(saved, 'slab').confirmed, false);
    assert.equal(task(saved, 'slab').assignedContact, 'Sample Concrete');
    const looped = structuredClone(saved.schedule);
    looped.tasks.find((item) => item.taskId === 'site-layout')!.predecessorId = 'slab';
    assert.equal(refused(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 2, requestId: 'save-2', schedule: looped })).code, 'dependency_cycle');
    const broken = { ...saved.schedule, jobId: 'OTHER' };
    assert.equal(refused(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 2, requestId: 'save-3', schedule: broken })).code, 'invalid_input');
  } finally {
    cleanup();
  }
});

test('a damaged store is reported and not replaced', () => {
  const { run, directory, cleanup } = setup();
  try {
    writeFileSync(join(directory, 'schedules.json'), '{not json');
    const damaged = refused(run('schedule.read', { jobId: 'SYN-JOB-1' }));
    assert.equal(damaged.code, 'store_damaged');
    assert.equal(damaged.status, 503);
  } finally {
    cleanup();
  }
});
