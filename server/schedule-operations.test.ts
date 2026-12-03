import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ScheduleDocument } from '../src/schedule/model.ts';
import { sendScheduleStart } from '../src/schedule/sync.ts';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { catalogView, httpStatus, runOperation, type OperationAnswer } from './operations.ts';
import { scheduleOperations, scheduleStoreFor } from './schedule-operations.ts';
import type { ScheduleActor } from './schedule-store.ts';

type ScheduleOperationAnswer = OperationAnswer;
const scheduleHttpStatus = httpStatus;
const scheduleNames = new Set(scheduleOperations.map((operation) => operation.name));
const scheduleCatalogView = () => catalogView().filter((operation) => scheduleNames.has(operation.name));

/** Synthetic jobs the tests schedule. A schedule belongs to a job that exists in the job store. */
const syntheticJobs = ['SYN-JOB-1', 'SYN-JOB-2', 'SYN-JOB-9', 'OTHER', 'constructor'];

const person: ScheduleActor = { kind: 'person' };
const agent: ScheduleActor = { kind: 'agent', label: 'synthetic-agent' };
const clock = { now: () => '2027-03-01T12:00:00.000Z', today: () => '2027-03-02' };

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'schedule-ops-'));
  const jobs = createJobStore(directory);
  for (const jobId of syntheticJobs) {
    jobs.createJob(jobId, { jobId, customerName: '', customerPhone: '', siteLabel: '', templateId: 'rough-bid-starter', draft: null, documents: [] }, { actor: person, at: clock.now() });
  }
  const store = scheduleStoreFor(jobs);
  const runAs = (name: string, input: unknown, actor: ScheduleActor) => runOperation(jobs, name, input, actor, clock.now, clock.today);
  const run = (name: string, input: unknown, actor: ScheduleActor = person) => runAs(name, input, actor);
  return { directory, jobs, store, run, runAs, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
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

test('the Start schedule dialog route takes the catalog inputs and receives field and identity refusals', async () => {
  const { run, store, cleanup } = setup();
  const start = (input: Parameters<typeof sendScheduleStart>[0]) => sendScheduleStart(input, async (url, init) => {
    assert.equal(url, '/api/operations/schedule.start');
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body, { input, actor: person });
    const answer = run('schedule.start', body.input, body.actor);
    return Response.json(answer, { status: scheduleHttpStatus(answer) });
  });
  try {
    const jobId = 'SYN-JOB-1';
    const input = { jobId, requestId: 'dialog-start', templateId: 'house-build-starter' };
    const template = await start({ ...input, templateId: 'unknown-template' });
    assert.equal(template.kind, 'refused');
    assert.deepEqual([template.code, template.field], ['unknown_template', 'templateId']);
    const date = await start({ ...input, anchorDate: '2027-02-29' });
    assert.equal(date.kind, 'refused');
    assert.equal(date.field, 'anchorDate');
    const job = await start({ ...input, jobId: 'SYN-JOB-NONE' });
    assert.equal(job.kind, 'refused');
    assert.equal(job.code, 'unknown_job');
    assert.equal(store.read(jobId), null);
    const created = await start(input);
    assert.equal(created.kind, 'accepted');
    assert.equal(created.schedule.anchorDate, null);
    const implicit = ok(run('schedule.start', { jobId: 'SYN-JOB-2', requestId: 'implicit-template' }));
    assert.deepEqual(created.schedule, { ...implicit.schedule, jobId });
    const exists = await start({ ...input, requestId: 'different-start' });
    assert.equal(exists.kind, 'refused');
    assert.equal(exists.code, 'schedule_exists');
    assert.equal(store.read(jobId)?.revision, 1);
  } finally {
    cleanup();
  }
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

test('regression: schedule.save makes a moved task tentative against the saved revision unless it was confirmed for the new start', () => {
  const { run, cleanup } = setup();
  try {
    ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 's', anchorDate: '2027-03-01' }));
    const confirmed = ok(run('schedule.task.confirmation', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'c', taskId: 'slab', status: 'confirmed' }));
    const savedStart = task(confirmed, 'slab').start!;
    assert.equal(task(confirmed, 'slab').confirmedForStart, savedStart);

    // An agent moves pinnedStart and start together and leaves confirmed: true with the old confirmation.
    const sneaky = structuredClone(confirmed.schedule);
    const slab = sneaky.tasks.find((item) => item.taskId === 'slab')!;
    Object.assign(slab, { scheduleMode: 'pinned', pinnedStart: '2027-05-03', start: '2027-05-03', finish: '2027-05-03' });
    const moved = ok(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 2, requestId: 'save-1', schedule: sneaky }, agent));
    assert.equal(task(moved, 'slab').start, '2027-05-03');
    assert.equal(task(moved, 'slab').confirmed, false);
    assert.equal(moved.moves.find((move) => move.taskId === 'slab')!.madeTentative, true);

    // A device that moved the task and then re-confirmed it for the new date keeps the confirmation.
    const reconfirmed = structuredClone(moved.schedule);
    const again = reconfirmed.tasks.find((item) => item.taskId === 'slab')!;
    Object.assign(again, { pinnedStart: '2027-05-10', start: '2027-05-10', finish: '2027-05-10', confirmed: true, confirmedForStart: '2027-05-10', confirmedForContact: again.assignedContact });
    const kept = ok(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 3, requestId: 'save-2', schedule: reconfirmed }));
    assert.deepEqual([task(kept, 'slab').start, task(kept, 'slab').confirmed, task(kept, 'slab').confirmedForStart], ['2027-05-10', true, '2027-05-10']);
    assert.equal(kept.moves.find((move) => move.taskId === 'slab')!.madeTentative, false);

    // An upstream duration change sent with matching downstream dates still makes the moved downstream task tentative.
    const upstream = structuredClone(kept.schedule);
    upstream.tasks.find((item) => item.taskId === 'framing')!.confirmed = true;
    upstream.tasks.find((item) => item.taskId === 'framing')!.confirmedForStart = kept.schedule.tasks.find((item) => item.taskId === 'framing')!.start;
    upstream.tasks.find((item) => item.taskId === 'framing')!.confirmedForContact = '';
    const withFraming = ok(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 4, requestId: 'save-3', schedule: upstream }));
    assert.equal(task(withFraming, 'framing').confirmed, true);
    const shifted = structuredClone(withFraming.schedule);
    shifted.tasks.find((item) => item.taskId === 'slab')!.durationDays = 4;
    const framing = shifted.tasks.find((item) => item.taskId === 'framing')!;
    framing.start = '2027-05-22';
    const afterShift = ok(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 5, requestId: 'save-4', schedule: shifted }));
    assert.notEqual(task(afterShift, 'framing').start, task(withFraming, 'framing').start);
    assert.equal(task(afterShift, 'framing').confirmed, false);
  } finally {
    cleanup();
  }
});

test('regression: schedule.save rejects a confirmed undated task, empty names and unknown fields', () => {
  const { run, store, cleanup } = setup();
  try {
    const started = ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 's' }));
    const undated = structuredClone(started.schedule);
    undated.tasks.find((item) => item.taskId === 'slab')!.confirmed = true;
    const refusedUndated = refused(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'a', schedule: undated }));
    assert.equal(refusedUndated.code, 'invalid_input');
    assert.match(refusedUndated.message, /no date, so it cannot be confirmed/);
    const blank = structuredClone(started.schedule);
    blank.tasks[0]!.name = '';
    assert.equal(refused(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'b', schedule: blank })).code, 'invalid_input');
    const extra = structuredClone(started.schedule) as unknown as { tasks: Record<string, unknown>[] };
    extra.tasks[0]!.secret = true;
    assert.match(refused(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'c', schedule: extra })).message, /unknown field secret/);
    assert.equal(refused(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'd', schedule: started.schedule, note: 'x' })).code, 'invalid_input');
    assert.equal(store.read('SYN-JOB-1')!.revision, 1);
  } finally {
    cleanup();
  }
});

test('schedule.save with baseRevision 0 creates a schedule started on a device, and refuses when one exists', () => {
  const { run, cleanup } = setup();
  try {
    const document = ok(run('schedule.start', { jobId: 'SYN-JOB-9', requestId: 'seed', anchorDate: '2027-03-01' })).schedule;
    const fromDevice = { ...structuredClone(document), jobId: 'SYN-JOB-2' };
    const created = ok(run('schedule.save', { jobId: 'SYN-JOB-2', baseRevision: 0, requestId: 'new-1', schedule: fromDevice }));
    assert.equal(created.revision, 1);
    assert.equal(ok(run('schedule.save', { jobId: 'SYN-JOB-2', baseRevision: 0, requestId: 'new-1', schedule: fromDevice })).replayed, true);
    const exists = refused(run('schedule.save', { jobId: 'SYN-JOB-2', baseRevision: 0, requestId: 'new-2', schedule: fromDevice }));
    assert.deepEqual([exists.code, exists.status, exists.details], ['stale_base_revision', 409, { baseRevision: 0, serverRevision: 1 }]);
  } finally {
    cleanup();
  }
});

test('regression: schedule.anchor.set accepts null to clear the job start, like the sheet', () => {
  const { run, cleanup } = setup();
  try {
    ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 's', anchorDate: '2027-03-01' }));
    const cleared = ok(run('schedule.anchor.set', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'a', anchorDate: null }, agent));
    assert.equal(cleared.schedule.anchorDate, null);
    assert.equal(task(cleared, 'site-layout').start, null);
    assert.equal(refused(run('schedule.anchor.set', { jobId: 'SYN-JOB-1', baseRevision: 2, requestId: 'b' })).details!.field, 'anchorDate');
    assert.equal(refused(run('schedule.anchor.set', { jobId: 'SYN-JOB-1', baseRevision: 2, requestId: 'b', anchorDate: '2027-02-30' })).code, 'invalid_input');
    const schema = scheduleCatalogView().find((operation) => operation.name === 'schedule.anchor.set')!.inputSchema as { properties: { anchorDate: { type: unknown } } };
    assert.deepEqual(schema.properties.anchorDate.type, ['string', 'null']);
  } finally {
    cleanup();
  }
});

test('regression: schedule.task.link keeps the predecessor when it is left out and unlinks on explicit null', () => {
  const { run, cleanup } = setup();
  try {
    ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 's', anchorDate: '2027-03-01' }));
    const lagOnly = ok(run('schedule.task.link', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'a', taskId: 'framing', lagDays: 1, scheduleMode: 'dependency' }, agent));
    assert.deepEqual([task(lagOnly, 'framing').predecessorId, task(lagOnly, 'framing').lagDays], ['slab', 1]);
    const unlinked = ok(run('schedule.task.link', { jobId: 'SYN-JOB-1', baseRevision: 2, requestId: 'b', taskId: 'framing', predecessorTaskId: null, lagDays: 0, scheduleMode: 'dependency' }, agent));
    assert.equal(task(unlinked, 'framing').predecessorId, null);
    assert.equal(task(unlinked, 'framing').start, '2027-03-01');
  } finally {
    cleanup();
  }
});

test('regression: a weekend finish from an agent is refused, not accepted with a different date', () => {
  const { run, store, cleanup } = setup();
  try {
    ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 's', anchorDate: '2027-03-01' }));
    const weekend = refused(run('schedule.task.finish', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'f', taskId: 'excavation', finish: '2027-03-06' }, agent));
    assert.deepEqual([weekend.code, weekend.status], ['finish_not_workday', 400]);
    assert.equal(store.read('SYN-JOB-1')!.revision, 1);
  } finally {
    cleanup();
  }
});

test('regression: prototype names such as constructor work as job and request IDs', () => {
  const { run, store, cleanup } = setup();
  try {
    const started = ok(run('schedule.start', { jobId: 'constructor', requestId: 'toString', anchorDate: '2027-03-01' }));
    assert.equal(started.revision, 1);
    assert.equal(store.read('constructor')!.revision, 1);
    assert.equal(refused(run('schedule.read', { jobId: 'toString' })).code, 'unknown_schedule');
    assert.equal(refused(run('schedule.read', { jobId: 'hasOwnProperty' })).code, 'unknown_schedule');
    // requestIds named like Object.prototype members are not falsely reported as reused.
    const first = ok(run('schedule.task.duration', { jobId: 'constructor', baseRevision: 1, requestId: 'constructor', taskId: 'slab', durationDays: 2 }));
    assert.equal(first.replayed, false);
    const second = ok(run('schedule.task.duration', { jobId: 'constructor', baseRevision: 2, requestId: 'valueOf', taskId: 'slab', durationDays: 3 }));
    assert.equal(second.revision, 3);
    assert.equal(ok(run('schedule.task.duration', { jobId: 'constructor', baseRevision: 1, requestId: 'constructor', taskId: 'slab', durationDays: 2 })).replayed, true);
    assert.equal(ok(run('schedule.read', { jobId: 'constructor', revision: 2 })).revision, 2);
    ok(run('schedule.start', { jobId: 'SYN-JOB-2', requestId: 'constructor' }));
  } finally {
    cleanup();
  }
});

test('actors use the shared shape { kind: person | agent, label? }; anything else is refused', () => {
  const { runAs, cleanup } = setup();
  try {
    for (const actor of [{ kind: 'robot' }, { kind: 'agent', label: 7 }, { kind: 'agent', label: 'x'.repeat(121) }, { kind: 'person', extra: 1 }, null]) {
      const answer = runAs('schedule.templates', {}, actor as unknown as ScheduleActor);
      assert.equal(answer.ok, false, JSON.stringify(actor));
    }
    const started = runAs('schedule.start', { jobId: 'SYN-JOB-1', requestId: 's' }, { kind: 'agent', label: '  ' });
    assert.deepEqual(ok(started).history.actor, { kind: 'agent' });
  } finally {
    cleanup();
  }
});

test('every app control named in the catalog exists on the Schedule screen', () => {
  const screen = readFileSync(new URL('../src/schedule/ScheduleScreen.tsx', import.meta.url), 'utf8');
  const workspace = readFileSync(new URL('../src/schedule/ScheduleWorkspace.tsx', import.meta.url), 'utf8');
  const controls: Record<string, string[]> = {
    'Schedule: Start schedule': ['Start schedule'],
    'Task pane: Pin and Unpin': ['aria-label={`Pin ', 'aria-label={`Unpin '],
    'Schedule sheet: + Add task': ['+ Add task'],
    'Schedule sheet: Task; task pane: Task': ['name`'],
    'Task pane: Remove': ['aria-label={`Remove '],
    'Schedule: Start in the header line, then Job start date or Clear job start': ['`Start ${', '<span>Finish {', 'Job start date', 'Clear job start'],
    'Task pane: Follows and Lag in workdays': ['<span>Follows</span>', '<span>Lag in workdays</span>'],
  };
  // Every key above is a catalog entry's app text, so a renamed control cannot pass by matching nothing.
  for (const app of Object.keys(controls)) assert.ok(scheduleOperations.some((operation) => operation.app === app), `catalog names ${app}`);
  for (const operation of scheduleOperations) {
    for (const needle of controls[operation.app] ?? []) assert.ok(screen.includes(needle), `${operation.name}: ${needle}`);
  }
  assert.ok(workspace.includes('Keep my copy') && workspace.includes('Use saved copy'));
});

test('the Schedule Start catalog wording matches the documented app entry point', () => {
  const operation = scheduleOperations.find(({ name }) => name === 'schedule.anchor.set');
  assert.ok(operation);
  const parity = readFileSync(new URL('../docs/AGENT_OPERATIONS.md', import.meta.url), 'utf8');
  assert.ok(parity.includes(`| \`schedule.anchor.set\` | write | ${operation.app} |`));
});

test('regression: schedule.save makes a confirmed task tentative when its contractor is changed or cleared without a new confirmation', () => {
  const { run, cleanup } = setup();
  try {
    ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 's', anchorDate: '2027-03-01' }));
    ok(run('schedule.task.assign', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'a', taskId: 'slab', assignedContact: 'Sample Crew A' }));
    const confirmed = ok(run('schedule.task.confirmation', { jobId: 'SYN-JOB-1', baseRevision: 2, requestId: 'c', taskId: 'slab', status: 'confirmed' }));
    assert.deepEqual([task(confirmed, 'slab').confirmed, task(confirmed, 'slab').confirmedForContact], [true, 'Sample Crew A']);

    // A whole-document write swaps contractor A for B and leaves confirmed: true with A's confirmation.
    const swapped = structuredClone(confirmed.schedule);
    swapped.tasks.find((item) => item.taskId === 'slab')!.assignedContact = 'Sample Crew B';
    const toB = ok(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 3, requestId: 'save-b', schedule: swapped }, agent));
    assert.deepEqual([task(toB, 'slab').assignedContact, task(toB, 'slab').confirmed, task(toB, 'slab').confirmedForContact], ['Sample Crew B', false, null]);

    // Clearing the contractor the same way also makes it tentative.
    const cleared = structuredClone(confirmed.schedule);
    cleared.tasks.find((item) => item.taskId === 'slab')!.assignedContact = '';
    const none = ok(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 4, requestId: 'save-none', schedule: cleared }, agent));
    assert.deepEqual([task(none, 'slab').assignedContact, task(none, 'slab').confirmed], ['', false]);

    // A device that reassigned offline and then had the new contractor confirm keeps that confirmation.
    const reassigned = structuredClone(none.schedule);
    const slab = reassigned.tasks.find((item) => item.taskId === 'slab')!;
    Object.assign(slab, { assignedContact: 'Sample Crew C', confirmed: true, confirmedForStart: slab.start, confirmedForContact: 'Sample Crew C' });
    const kept = ok(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 5, requestId: 'save-c', schedule: reassigned }));
    assert.deepEqual([task(kept, 'slab').assignedContact, task(kept, 'slab').confirmed, task(kept, 'slab').confirmedForContact], ['Sample Crew C', true, 'Sample Crew C']);
  } finally {
    cleanup();
  }
});

test('a finished task stays put through agent edits and app saves; reopening it lets it follow again', () => {
  const { run, cleanup } = setup();
  try {
    ok(run('schedule.start', { jobId: 'SYN-JOB-1', requestId: 's', anchorDate: '2027-03-01' }));
    ok(run('schedule.task.assign', { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'a', taskId: 'excavation', assignedContact: 'Sample Excavating Co' }));
    ok(run('schedule.task.confirmation', { jobId: 'SYN-JOB-1', baseRevision: 2, requestId: 'c', taskId: 'excavation', status: 'confirmed' }));
    const done = ok(run('schedule.task.completion', { jobId: 'SYN-JOB-1', baseRevision: 3, requestId: 'd', taskId: 'excavation', status: 'complete' }, agent));
    const kept = [task(done, 'excavation').start, task(done, 'excavation').finish, true, 'Sample Excavating Co'];

    // An agent moves the earlier task: the finished task keeps its dates and confirmation.
    const moved = ok(run('schedule.task.start', { jobId: 'SYN-JOB-1', baseRevision: 4, requestId: 'm', taskId: 'site-layout', start: '2027-03-15' }, agent));
    const excavation = task(moved, 'excavation');
    assert.deepEqual([excavation.start, excavation.finish, excavation.confirmed, excavation.assignedContact], kept);
    assert.equal(moved.moves.some((move) => move.taskId === 'excavation'), false);
    assert.equal(task(moved, 'footings').start, task(done, 'footings').start);

    // The app saves a whole schedule it edited the same way: the one rule check agrees and keeps it as sent.
    const fromApp = structuredClone(moved.schedule);
    fromApp.anchorDate = '2027-03-22';
    const footings = fromApp.tasks.find((item) => item.taskId === 'footings')!;
    footings.lagDays = 2;
    footings.start = '2027-03-08';
    footings.finish = '2027-03-09';
    const saved = ok(run('schedule.save', { jobId: 'SYN-JOB-1', baseRevision: 5, requestId: 'save', schedule: fromApp }));
    assert.deepEqual(task(saved, 'footings'), footings);
    assert.deepEqual(task(saved, 'excavation'), fromApp.tasks.find((item) => item.taskId === 'excavation'));

    // Reopened, it follows its predecessor again and needs a new confirmation.
    const reopened = ok(run('schedule.task.completion', { jobId: 'SYN-JOB-1', baseRevision: 6, requestId: 'o', taskId: 'excavation', status: 'open' }));
    assert.deepEqual([task(reopened, 'excavation').start, task(reopened, 'excavation').confirmed], ['2027-03-16', false]);
    assert.ok(reopened.needsConfirmation.some((item) => item.taskId === 'excavation'));
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// A schedules.json replacement that Windows still holds after the store's bounded retry

/** Count and optionally fail every rename onto schedules.json; `decide` returns the code to fail with, or null. */
function heldSchedulesSave(t: TestContext, directory: string, decide: () => string | null) {
  const destination = join(directory, 'schedules.json');
  const rename = fs.renameSync;
  let attempts = 0;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === destination) {
      attempts += 1;
      const code = decide();
      if (code) throw Object.assign(new Error(`synthetic ${code} replacing ${destination}`), { code, syscall: 'rename' });
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return { attempts: () => attempts };
}

function savedSchedules(directory: string) {
  const bytes = readFileSync(join(directory, 'schedules.json'));
  const schedules = (JSON.parse(bytes.toString('utf8')) as {
    schedules: Record<string, { revision: number; revisions: Record<string, unknown>; requests: Record<string, unknown>; history: { requestId: string }[] }>;
  }).schedules;
  const view = Object.fromEntries(Object.entries(schedules).map(([jobId, stored]) => [jobId, {
    revision: stored.revision,
    revisions: Object.keys(stored.revisions).sort(),
    receipts: Object.keys(stored.requests).sort(),
    history: stored.history.map(({ requestId }) => requestId),
  }]));
  return { bytes, view };
}

function assertScheduleSaveBusy(answer: ScheduleOperationAnswer, jobId: string, directory: string) {
  const refusal = refused(answer);
  assert.deepEqual([refusal.code, refusal.status], ['schedule_save_busy', 423]);
  assert.deepEqual(refusal.details, { jobId });
  assert.match(refusal.message, /not committed.*Send the same request again/);
  assert.equal(refusal.message.includes(directory), false, 'no local path is exposed');
  assert.equal(JSON.stringify(answer).includes('synthetic'), false, 'the rename error stays on the server');
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`a schedule edit held by ${code} on every attempt answers 423 schedule_save_busy, then the same request saves once and replays`, (t) => {
    const { run, directory, cleanup } = setup();
    t.after(cleanup);
    const jobId = 'SYN-JOB-1';
    ok(run('schedule.start', { jobId, requestId: 'held-start', anchorDate: '2027-03-01' }));
    const before = savedSchedules(directory);
    let held = true;
    const save = heldSchedulesSave(t, directory, () => (held ? code : null));
    const edit = { jobId, baseRevision: 1, requestId: 'held-anchor', anchorDate: '2027-03-08' };

    assertScheduleSaveBusy(run('schedule.anchor.set', edit), jobId, directory);
    assert.equal(save.attempts(), 5, 'the store\'s bounded schedule');
    // The previous schedules.json bytes, revision, revisions, history and receipts are unchanged.
    assert.deepEqual(savedSchedules(directory), before);
    // Stale, invalid and rule refusals keep their own answers and never reach a save attempt.
    const stale = refused(run('schedule.anchor.set', { ...edit, baseRevision: 2, requestId: 'held-stale' }));
    assert.deepEqual([stale.code, stale.status], ['stale_base_revision', 409]);
    assert.equal(refused(run('schedule.task.rename', { jobId, baseRevision: 1, requestId: 'held-blank', taskId: 'framing', name: '' })).code, 'invalid_input');
    assert.equal(refused(run('schedule.task.remove', { jobId, baseRevision: 1, requestId: 'held-remove', taskId: 'framing' })).code, 'task_has_successors');
    assert.equal(save.attempts(), 5);

    held = false;
    const saved = ok(run('schedule.anchor.set', edit));
    assert.deepEqual([saved.revision, saved.replayed, saved.schedule.anchorDate], [2, false, '2027-03-08']);
    const replay = ok(run('schedule.anchor.set', edit));
    assert.deepEqual([replay.revision, replay.replayed], [2, true]);
    assert.deepEqual(replay.schedule, saved.schedule);
    assert.equal(save.attempts(), 6);
    assert.deepEqual(savedSchedules(directory).view[jobId]!.history, ['held-start', 'held-anchor']);
  });
}

test('schedule.start held through every attempt answers 423 schedule_save_busy, then the same request starts the schedule once', (t) => {
  const { run, store, directory, cleanup } = setup();
  t.after(cleanup);
  ok(run('schedule.start', { jobId: 'SYN-JOB-9', requestId: 'other-start', anchorDate: '2027-03-01' }));
  const before = savedSchedules(directory);
  let held = true;
  const save = heldSchedulesSave(t, directory, () => (held ? 'EBUSY' : null));
  const start = { jobId: 'SYN-JOB-1', requestId: 'held-start', anchorDate: '2027-03-01' };

  assertScheduleSaveBusy(run('schedule.start', start), start.jobId, directory);
  assert.equal(save.attempts(), 5);
  assert.deepEqual(savedSchedules(directory), before);
  assert.equal(store.read(start.jobId), null);

  held = false;
  const created = ok(run('schedule.start', start));
  assert.deepEqual([created.revision, created.replayed], [1, false]);
  assert.equal(ok(run('schedule.start', start)).replayed, true);
  assert.equal(save.attempts(), 6);
  assert.deepEqual(savedSchedules(directory).view[start.jobId]!.history, ['held-start']);
});

test('schedule.save held through every attempt answers 423 for a create and for an update, then each saves once and replays', (t) => {
  const { run, directory, cleanup } = setup();
  t.after(cleanup);
  const document = ok(run('schedule.start', { jobId: 'SYN-JOB-9', requestId: 'seed', anchorDate: '2027-03-01' })).schedule;
  let held = true;
  const save = heldSchedulesSave(t, directory, () => (held ? 'EPERM' : null));
  const create = { jobId: 'SYN-JOB-2', baseRevision: 0, requestId: 'device-create', schedule: { ...structuredClone(document), jobId: 'SYN-JOB-2' } };
  const renamed = structuredClone(document);
  renamed.tasks.find((item) => item.taskId === 'framing')!.name = 'Synthetic framing';
  const update = { jobId: 'SYN-JOB-9', baseRevision: 1, requestId: 'device-update', schedule: renamed };
  const before = savedSchedules(directory);

  assertScheduleSaveBusy(run('schedule.save', create), create.jobId, directory);
  assertScheduleSaveBusy(run('schedule.save', update), update.jobId, directory);
  assert.equal(save.attempts(), 10);
  assert.deepEqual(savedSchedules(directory), before);

  held = false;
  assert.deepEqual([ok(run('schedule.save', create)).revision, ok(run('schedule.save', create)).replayed], [1, true]);
  const updated = ok(run('schedule.save', update));
  assert.deepEqual([updated.revision, updated.replayed, task(updated, 'framing').name], [2, false, 'Synthetic framing']);
  assert.equal(ok(run('schedule.save', update)).replayed, true);
  assert.equal(save.attempts(), 12);
  const after = savedSchedules(directory).view;
  assert.deepEqual([after['SYN-JOB-2']!.history, after['SYN-JOB-9']!.history], [['device-create'], ['seed', 'device-update']]);
});

test('a schedule edit held briefly is waited out and saves one revision', (t) => {
  const { run, directory, cleanup } = setup();
  t.after(cleanup);
  const jobId = 'SYN-JOB-1';
  ok(run('schedule.start', { jobId, requestId: 'brief-start', anchorDate: '2027-03-01' }));
  let failures = 2;
  const save = heldSchedulesSave(t, directory, () => (failures-- > 0 ? 'EACCES' : null));
  const renamed = ok(run('schedule.task.rename', { jobId, baseRevision: 1, requestId: 'brief-rename', taskId: 'framing', name: 'Synthetic framing' }));
  assert.deepEqual([renamed.revision, renamed.replayed], [2, false]);
  assert.equal(save.attempts(), 3);
  const saved = savedSchedules(directory).view[jobId]!;
  assert.deepEqual([saved.revision, saved.revisions, saved.history], [2, ['1', '2'], ['brief-start', 'brief-rename']]);
});

test('another schedule save error gets one attempt and keeps its own error', (t) => {
  const { run, directory, cleanup } = setup();
  t.after(cleanup);
  const jobId = 'SYN-JOB-1';
  ok(run('schedule.start', { jobId, requestId: 'eio-start', anchorDate: '2027-03-01' }));
  const before = savedSchedules(directory);
  const save = heldSchedulesSave(t, directory, () => 'EIO');
  assert.throws(() => run('schedule.anchor.set', { jobId, baseRevision: 1, requestId: 'eio-anchor', anchorDate: '2027-03-08' }),
    (error) => (error as NodeJS.ErrnoException).code === 'EIO' && !(error as { scheduleSaveHeld?: unknown }).scheduleSaveHeld);
  assert.equal(save.attempts(), 1);
  assert.deepEqual(savedSchedules(directory), before);
});

const root = fileURLToPath(new URL('..', import.meta.url));

function runProjects(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', ...args], {
      cwd: root,
      env: { ...process.env, ...env },
      timeout: 30_000,
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? -1 : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

test('over the local API and the projects CLI, a held schedule save answers 423 schedule_save_busy, then the same request saves once', async (t) => {
  const { jobs, run, directory, cleanup } = setup();
  const server = createServer((request, response) => {
    handleApi(jobs, request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'local_api_failed' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    cleanup();
  });
  const address = server.address();
  const api = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  const post = async (name: string, input: Record<string, unknown>) => {
    const response = await fetch(`${api}/api/operations/${name}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input, actor: person }),
    });
    return { status: response.status, text: await response.text() };
  };
  const jobId = 'SYN-JOB-1';
  const document = ok(run('schedule.start', { jobId, requestId: 'route-start', anchorDate: '2027-03-01' })).schedule;
  let held = true;
  const save = heldSchedulesSave(t, directory, () => (held ? 'EBUSY' : null));
  const renamed = structuredClone(document);
  renamed.tasks.find((item) => item.taskId === 'framing')!.name = 'Synthetic framing';
  const appSave = { jobId, baseRevision: 1, requestId: 'route-save', schedule: renamed };

  const busy = await post('schedule.save', appSave);
  assert.equal(busy.status, 423);
  const answer = JSON.parse(busy.text) as ScheduleOperationAnswer;
  assert.equal(answer.ok, false);
  if (!answer.ok) assert.deepEqual([answer.operation, answer.error.code, answer.error.details], ['schedule.save', 'schedule_save_busy', { jobId }]);
  assert.equal(busy.text.includes(directory.replaceAll('\\', '\\\\')) || busy.text.includes('synthetic EBUSY'), false);

  const env = { PROJECTS_API: api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI agent' };
  const cliEdit = ['schedule.task.duration', '--input', JSON.stringify({ jobId: 'SYN-JOB-2', baseRevision: 1, requestId: 'cli-duration', taskId: 'framing', durationDays: 9 })];
  held = false;
  ok(run('schedule.start', { jobId: 'SYN-JOB-2', requestId: 'cli-start', anchorDate: '2027-03-01' }));
  held = true;
  const cliBusy = await runProjects(cliEdit, env);
  assert.equal(cliBusy.code, 1);
  assert.equal((JSON.parse(cliBusy.stdout) as ScheduleOperationAnswer).ok, false);
  assert.match(cliBusy.stderr, /^schedule_save_busy: /);
  assert.equal(save.attempts(), 11);

  held = false;
  const saved = await post('schedule.save', appSave);
  assert.equal(saved.status, 200);
  assert.deepEqual([(JSON.parse(saved.text) as { result: Accepted }).result.revision, (JSON.parse(saved.text) as { result: Accepted }).result.replayed], [2, false]);
  const replayed = await post('schedule.save', appSave);
  assert.equal((JSON.parse(replayed.text) as { result: Accepted }).result.replayed, true);
  const cliSaved = await runProjects(cliEdit, env);
  assert.equal(cliSaved.code, 0, cliSaved.stderr);
  assert.deepEqual([JSON.parse(cliSaved.stdout).result.revision, JSON.parse(cliSaved.stdout).result.replayed], [2, false]);
  const cliReplay = await runProjects(cliEdit, env);
  assert.equal(JSON.parse(cliReplay.stdout).result.replayed, true);
  assert.equal(save.attempts(), 13);
  const after = savedSchedules(directory).view;
  assert.deepEqual([after[jobId]!.history, after['SYN-JOB-2']!.history], [['route-start', 'route-save'], ['cli-start', 'cli-duration']]);
});
