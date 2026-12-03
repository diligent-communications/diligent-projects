import assert from 'node:assert/strict';
import fs, { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { backupManifest } from './backup.ts';
import { createJobStore } from './job-store.ts';
import {
  recoverBillingStages, recoverDrawsStages, recoverJobsStages, recoverScheduleStages, recoverThemeStages, recoverWordingStages,
} from './jobs-stage.ts';
import { httpStatus, runOperation } from './operations.ts';

// Each Schedule save stages schedules.json under its own name `schedules.json.<uuid>.tmp`, owned by the record
// `.staging-schedules+<uuid>` (length, SHA-256 and the identity taken at creation), the same custody as the Jobs, Draws,
// Billing, wording and Appearance saves. A stage Windows still holds after a refused save is kept with its record and
// removed once released.

const actor = { kind: 'agent', label: 'Synthetic Schedule stage test' } as const;
const jobId = 'job-synthetic-1';
const stagePattern = /^schedules\.json\.[0-9a-f-]{36}\.tmp$/;
const recordPattern = /^\.staging-schedules\+[0-9a-f-]{36}$/;

type Stored = { revision: number; document: { anchorDate?: string | null }; requests: Record<string, unknown>; history: { requestId: string; revision: number }[] };

/** A synthetic job with a Schedule started from the house template at revision 1. */
function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-schedule-stage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const jobs = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) => runOperation(jobs, name, input, actor, () => '2026-12-03T12:00:00.000Z', () => '2026-12-03');
  const must = <T = { revision: number; replayed: boolean }>(name: string, input: Record<string, unknown> = {}) => {
    const answer = call(name, input);
    assert.ok(answer.ok, JSON.stringify(answer));
    return answer.result as T;
  };
  must('job.create', { jobId, customerName: 'Synthetic Job', siteLabel: 'Synthetic site' });
  must('schedule.start', { jobId, requestId: 'seed-schedule', anchorDate: '2026-12-01' });
  const schedules = join(directory, 'schedules.json');
  const stored = (id = jobId) => (JSON.parse(readFileSync(schedules, 'utf8')) as { schedules: Record<string, Stored> }).schedules[id];
  const state = () => {
    const s = stored()!;
    return { revision: s.revision, anchorDate: s.document.anchorDate ?? null, receipts: Object.keys(s.requests).sort(), history: s.history.map(({ requestId, revision }) => `${requestId}@${revision}`) };
  };
  return {
    directory, jobs, call, must, schedules, stored, state,
    stages: () => readdirSync(directory).filter((name) => stagePattern.test(name)),
    records: () => readdirSync(directory).filter((name) => recordPattern.test(name)),
  };
}

function mockFs<K extends 'renameSync' | 'unlinkSync'>(t: TestContext, name: K, wrap: (real: typeof fs[K]) => typeof fs[K]) {
  const real = fs[name];
  const stub = t.mock.method(fs, name, wrap(real.bind(fs) as typeof fs[K]) as never);
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
}

/** Refuse the rename onto schedules.json, and removal of a Schedule stage, the way Windows does while it holds the stage. */
function holdStage(t: TestContext, directory: string, held: () => boolean) {
  mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (held() && String(to) === join(directory, 'schedules.json')) throw Object.assign(new Error('synthetic EBUSY replacing schedules.json'), { code: 'EBUSY' });
    return real(from, to);
  }) as typeof fs.renameSync);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (held() && stagePattern.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
}

const anchor = { jobId, baseRevision: 1, requestId: 'anchor-held', anchorDate: '2026-12-08' };

test('a held Schedule stage keeps its record through a restart; the exact retry saves once; it is reclaimed once released', (t) => {
  const s = setup(t);
  const previous = readFileSync(s.schedules);
  let held = true;
  holdStage(t, s.directory, () => held);
  const busy = s.call('schedule.anchor.set', anchor);
  assert.ok(!busy.ok);
  assert.deepEqual([busy.error.code, httpStatus(busy)], ['schedule_save_busy', 423]);
  assert.equal(JSON.stringify(busy).includes(s.directory.replaceAll('\\', '\\\\')), false, 'no local path');
  assert.deepEqual(readFileSync(s.schedules), previous, 'the previous schedules.json is unchanged: no revision, receipt or history');
  const [stage] = s.stages();
  assert.ok(stage, 'the held stage is kept');
  assert.equal(s.records().length, 1, 'with its ownership record');
  assert.deepEqual(recoverScheduleStages(s.directory), { removed: 0, kept: 1 }, 'still held after a restart: kept');

  held = false;
  const stillHeld = new Set([stage!]);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (stillHeld.has(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
  const saved = s.must('schedule.anchor.set', anchor);
  assert.deepEqual([saved.revision, saved.replayed], [2, false]);
  assert.deepEqual(s.state(), { revision: 2, anchorDate: '2026-12-08', receipts: ['anchor-held', 'seed-schedule'], history: ['seed-schedule@1', 'anchor-held@2'] }, 'saved once');
  assert.deepEqual(s.stages(), [stage], 'the older stage stays held and was never published');
  const committed = readFileSync(s.schedules);

  stillHeld.clear();
  assert.deepEqual(recoverScheduleStages(s.directory), { removed: 1, kept: 0 });
  assert.deepEqual([s.stages(), s.records()], [[], []]);
  assert.deepEqual(readFileSync(s.schedules), committed, 'the committed Schedule is preserved: cleanup never publishes');
  const replay = s.must('schedule.anchor.set', anchor);
  assert.deepEqual([replay.revision, replay.replayed], [2, true]);
  assert.deepEqual(s.state().receipts.filter((id) => id === 'anchor-held'), ['anchor-held'], 'one receipt');
});

test('schedule.save (the device-applied route) and schedule.start keep a held stage, then the exact retry saves once and replays', (t) => {
  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  const document = structuredClone(s.stored()!.document) as Record<string, unknown>;
  const save = { jobId, baseRevision: 1, requestId: 'save-held', schedule: { ...document, anchorDate: '2026-12-15' } };
  const busySave = s.call('schedule.save', save);
  assert.ok(!busySave.ok && busySave.error.code === 'schedule_save_busy', JSON.stringify(busySave));
  assert.deepEqual(s.state().receipts, ['seed-schedule']);

  s.must('job.create', { jobId: 'job-synthetic-2', customerName: 'Second Synthetic Job', siteLabel: 'Second site' });
  const start = { jobId: 'job-synthetic-2', requestId: 'start-held', anchorDate: '2026-12-02' };
  const busyStart = s.call('schedule.start', start);
  assert.ok(!busyStart.ok && busyStart.error.code === 'schedule_save_busy', JSON.stringify(busyStart));
  assert.equal(s.stored('job-synthetic-2'), undefined, 'no Schedule was created');
  assert.equal(s.stages().length, 2, 'both held stages are kept');

  held = false;
  const saved = s.must('schedule.save', save);
  assert.deepEqual([saved.revision, saved.replayed], [2, false]);
  assert.deepEqual(s.must('schedule.save', save), { ...saved, replayed: true });
  assert.equal(s.state().anchorDate, '2026-12-15');
  const started = s.must('schedule.start', start);
  assert.deepEqual([started.revision, started.replayed], [1, false]);
  assert.deepEqual(s.must('schedule.start', start), { ...started, replayed: true });
  assert.deepEqual(recoverScheduleStages(s.directory), { removed: 2, kept: 0 });
  assert.deepEqual([s.stages(), s.records()], [[], []]);
});

test('stale, reused and invalid Schedule requests keep their refusals and stage nothing', (t) => {
  const s = setup(t);
  holdStage(t, s.directory, () => true);
  const before = readFileSync(s.schedules);
  const refused = (name: string, input: Record<string, unknown>, status: number, code: string) => {
    const answer = s.call(name, input);
    assert.ok(!answer.ok, JSON.stringify(answer));
    assert.deepEqual([answer.error.code, httpStatus(answer)], [code, status]);
  };
  refused('schedule.anchor.set', { ...anchor, baseRevision: 7 }, 409, 'stale_base_revision');
  refused('schedule.anchor.set', { ...anchor, requestId: 'seed-schedule' }, 409, 'request_id_reused');
  refused('schedule.anchor.set', { ...anchor, anchorDate: 'not a date' }, 400, 'invalid_input');
  assert.deepEqual([s.stages(), s.records()], [[], []]);
  assert.deepEqual(readFileSync(s.schedules), before);
});

test('an earlier fixed schedules.json.tmp and an unowned lookalike are never overwritten or removed', (t) => {
  const s = setup(t);
  const legacy = join(s.directory, 'schedules.json.tmp');
  writeFileSync(legacy, readFileSync(s.schedules));
  const lookalike = join(s.directory, 'schedules.json.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp');
  writeFileSync(lookalike, readFileSync(s.schedules));
  const bytes = readFileSync(legacy);
  s.must('schedule.anchor.set', anchor);
  assert.deepEqual(recoverScheduleStages(s.directory), { removed: 0, kept: 0 });
  assert.deepEqual(readFileSync(legacy), bytes, 'the earlier fixed temp file is not reused or overwritten');
  assert.deepEqual(readFileSync(lookalike), bytes);
});

test('a replaced, changed or hard-linked stage, a damaged or mismatched record, or a linked data folder keeps the stage', (t) => {
  const cases: Array<[string, (stage: string, record: string, directory: string) => void]> = [
    ['stage replaced by a same-content file', (stage) => {
      writeFileSync(`${stage}.replacement`, readFileSync(stage));
      renameSync(`${stage}.replacement`, stage);
    }],
    ['stage bytes changed', (stage) => writeFileSync(stage, Buffer.alloc(readFileSync(stage).length, 0x20))],
    ['stage with a second link', (stage, _record, directory) => linkSync(stage, join(directory, 'outside-link'))],
    ['damaged record', (_stage, record) => writeFileSync(record, 'not json')],
    ['record for another length', (_stage, record) => writeFileSync(record, readFileSync(record, 'utf8').replace(/"byteLength":\d+/, '"byteLength":1'))],
    ['theme schema in a Schedule record', (_stage, record) => writeFileSync(record, readFileSync(record, 'utf8').replace('schedules-stage/v1', 'theme-stage/v1'))],
  ];
  for (const [name, change] of cases) {
    const s = setup(t);
    let held = true;
    holdStage(t, s.directory, () => held);
    assert.equal(s.call('schedule.anchor.set', anchor).ok, false);
    held = false;
    const stage = join(s.directory, s.stages()[0]!);
    const record = join(s.directory, s.records()[0]!);
    change(stage, record, s.directory);
    const bytes = readFileSync(stage);
    assert.equal(recoverScheduleStages(s.directory).removed, 0, name);
    assert.deepEqual(readFileSync(stage), bytes, `${name}: the stage stays`);
    assert.ok(existsSync(record), `${name}: the record stays`);
  }

  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.equal(s.call('schedule.anchor.set', anchor).ok, false);
  held = false;
  const outside = mkdtempSync(join(tmpdir(), 'projects-schedule-link-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(s.directory, join(outside, 'data'), 'junction');
  assert.deepEqual(recoverScheduleStages(join(outside, 'data')), { removed: 0, kept: 0 }, 'a linked data folder is not entered');
  assert.equal(s.stages().length, 1);
});

test('each store recovery settles only its own records, and backups leave out both Schedule names', (t) => {
  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.equal(s.call('schedule.anchor.set', anchor).ok, false);
  held = false;
  for (const recover of [recoverJobsStages, recoverDrawsStages, recoverBillingStages, recoverWordingStages, recoverThemeStages]) {
    assert.deepEqual(recover(s.directory), { removed: 0, kept: 0 });
  }
  assert.equal(s.stages().length, 1);
  const manifest = backupManifest(s.directory, '2026-12-03T00:00:00.000Z');
  const archived = JSON.stringify([manifest.entries, manifest.unclaimed]);
  assert.equal(archived.includes('schedules.json.'), false);
  assert.equal(archived.includes('.staging-schedules+'), false);
  assert.ok(manifest.leftOut.includes(s.stages()[0]!));
  assert.ok(manifest.leftOut.includes(s.records()[0]!));
  assert.deepEqual(recoverScheduleStages(s.directory), { removed: 1, kept: 0 });
});
