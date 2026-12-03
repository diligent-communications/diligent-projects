import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { applyScheduleEdit } from '../src/schedule/engine.ts';
import type { ScheduleDocument } from '../src/schedule/model.ts';
import { findScheduleTemplate, startFromTemplate } from '../src/schedule/templates.ts';
import { createScheduleStore } from './schedule-store.ts';

const jobId = 'SYN-SCHEDULE-1';
const actor = { kind: 'person' } as const;
const at = '2027-03-01T12:00:00.000Z';
const edit = {
  requestId: 'edit-anchor', contentHash: 'synthetic-anchor', baseRevision: 1,
  meta: { actor, at, operation: 'schedule.anchor.set' },
};

function moveAnchor(document: ScheduleDocument) {
  return applyScheduleEdit(document, { kind: 'setAnchor', anchorDate: '2027-03-02' });
}

function seededSchedule(t: TestContext) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'schedule-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createScheduleStore(directory);
  const template = findScheduleTemplate('house-build-starter');
  assert.ok(template);
  const previous = startFromTemplate(template, jobId, '2027-03-01');
  const created = store.create(jobId, {
    requestId: 'start', contentHash: 'synthetic-start', meta: { actor, at, operation: 'schedule.start' },
  }, () => previous);
  assert.equal(created.status, 'accepted');
  return { store, previous, destination: join(directory, 'schedules.json') };
}

/** This save's own stage beside schedules.json: `schedules.json.<uuid>.tmp` (see jobs-stage). */
const schedulesStagePattern = /^schedules\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
/** Any Schedule stage or ownership record left beside schedules.json. */
const schedulesStages = (destination: string) => fs.readdirSync(dirname(destination))
  .filter((name) => schedulesStagePattern.test(name) || name.startsWith('.staging-schedules+'));

function renameAttempts(t: TestContext, destination: string, beforeRename: () => void) {
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    assert.equal(dirname(String(from)), dirname(destination));
    assert.match(basename(String(from)), schedulesStagePattern);
    assert.equal(to, destination);
    beforeRename();
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  return mocked.mock;
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`Schedule commits one revision after a transient ${code} and replays without another rename`, (t) => {
    const { store, previous, destination } = seededSchedule(t);
    const committed = fs.readFileSync(destination);
    let failuresLeft = 2;
    let edits = 0;
    const attempts = renameAttempts(t, destination, () => {
      assert.deepEqual(fs.readFileSync(destination), committed);
      if (failuresLeft-- > 0) throw Object.assign(new Error('rename locked'), { code });
    });

    const saved = store.apply(jobId, edit, (current) => {
      edits += 1;
      return moveAnchor(current);
    });
    assert.equal(saved.status, 'accepted');
    assert.equal(saved.ack.revision, 2);
    assert.equal(edits, 1);
    assert.equal(attempts.callCount(), 3);
    assert.deepEqual(schedulesStages(destination), [], 'no stage or ownership record is left');
    assert.deepEqual(store.readRevision(jobId, 1)?.document, previous);
    assert.deepEqual(store.read(jobId)?.document, moveAnchor(previous));
    assert.deepEqual(store.read(jobId)?.history.map(({ requestId, revision }) => [requestId, revision]), [['start', 1], [edit.requestId, 2]]);

    const replay = store.apply(jobId, edit, () => assert.fail('replay must not run the edit'));
    assert.deepEqual(replay, { ...saved, replayed: true });
    assert.equal(attempts.callCount(), 3);
  });
}

test('an exhausted Schedule rename keeps the error and committed bytes, and a reopened store saves under a new stage', (t) => {
  const { store, previous, destination } = seededSchedule(t);
  const committed = fs.readFileSync(destination);
  const busy = Object.assign(new Error('rename still locked'), { code: 'EBUSY' });
  let locked = true;
  const attempts = renameAttempts(t, destination, () => {
    if (locked) throw busy;
  });

  assert.throws(() => store.apply(jobId, edit, moveAnchor), (error) => error === busy);
  assert.equal(attempts.callCount(), 5);
  assert.deepEqual(fs.readFileSync(destination), committed);
  assert.equal(store.read(jobId)?.revision, 1);
  assert.deepEqual(store.read(jobId)?.history.map(({ requestId }) => requestId), ['start']);
  assert.equal(store.readRevision(jobId, 2), null);
  // This save's own stage was removed at once, since Windows allowed it; nothing else was written beside schedules.json.
  assert.deepEqual(schedulesStages(destination), []);

  locked = false;
  const reopened = createScheduleStore(store.directory);
  const saved = reopened.apply(jobId, edit, moveAnchor);
  assert.equal(saved.status, 'accepted');
  assert.equal(saved.replayed, false);
  assert.equal(saved.ack.revision, 2);
  assert.deepEqual(reopened.read(jobId)?.document, moveAnchor(previous));
  assert.equal(attempts.callCount(), 6);
  assert.deepEqual(schedulesStages(destination), []);
});

test('Schedule propagates a non-retryable rename error after one attempt', (t) => {
  const { store, destination } = seededSchedule(t);
  const committed = fs.readFileSync(destination);
  const error = Object.assign(new Error('rename failed for another reason'), { code: 'EIO' });
  const attempts = renameAttempts(t, destination, () => { throw error; });
  assert.throws(() => store.apply(jobId, edit, moveAnchor), (caught) => caught === error);
  assert.equal(attempts.callCount(), 1);
  assert.deepEqual(fs.readFileSync(destination), committed);
});

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`an exhausted ${code} Schedule save marks the same error scheduleSaveHeld for apply and create, and commits nothing`, (t) => {
    const { store, destination } = seededSchedule(t);
    const committed = fs.readFileSync(destination);
    let held = Object.assign(new Error(`synthetic ${code}`), { code });
    const attempts = renameAttempts(t, destination, () => {
      throw held;
    });

    const onApply = held;
    assert.throws(() => store.apply(jobId, edit, moveAnchor), (error) => error === onApply);
    assert.equal((onApply as { scheduleSaveHeld?: unknown }).scheduleSaveHeld, true);
    assert.equal(Object.keys(onApply).includes('scheduleSaveHeld'), false, 'the mark is not enumerable');
    assert.equal(attempts.callCount(), 5);

    held = Object.assign(new Error(`synthetic ${code} on create`), { code });
    const onCreate = held;
    assert.throws(() => store.create('SYN-SCHEDULE-2', {
      requestId: 'start-2', contentHash: 'synthetic-start-2', meta: { actor, at, operation: 'schedule.start' },
    }, () => ({ ...moveAnchor(store.read(jobId)!.document), jobId: 'SYN-SCHEDULE-2' })),
    (error) => error === onCreate && (error as { scheduleSaveHeld?: unknown }).scheduleSaveHeld === true);
    assert.equal(attempts.callCount(), 10);
    assert.deepEqual(fs.readFileSync(destination), committed);
    assert.equal(store.read('SYN-SCHEDULE-2'), null);
    assert.equal(store.read(jobId)?.revision, 1);
  });
}

test('a non-sharing Schedule rename error is not marked scheduleSaveHeld', (t) => {
  const { store, destination } = seededSchedule(t);
  const error = Object.assign(new Error('rename failed for another reason'), { code: 'EIO' });
  const attempts = renameAttempts(t, destination, () => { throw error; });
  assert.throws(() => store.apply(jobId, edit, moveAnchor), (caught) => caught === error);
  assert.equal((error as { scheduleSaveHeld?: unknown }).scheduleSaveHeld, undefined);
  assert.equal(attempts.callCount(), 1);
});
