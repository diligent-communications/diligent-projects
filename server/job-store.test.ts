import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { JobSnapshot } from '../src/jobs/revision.ts';
import { maxDocumentBytes } from '../src/jobs/limits.ts';
import { confinedPath, createJobStore, hashBytes, isStorageId } from './job-store.ts';

function snapshot(customerName: string): JobSnapshot {
  return {
    jobId: 'SYN-JOB-1',
    customerName,
    customerPhone: '',
    siteLabel: '100 Synthetic Street',
    templateId: 'rough-bid-starter',
    draft: null,
    documents: [],
  };
}

test('the local store replays one write and keeps bytes beside the job', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-job-store-'));
  try {
    const store = createJobStore(directory);
    const created = store.createJob('SYN-JOB-1', snapshot('Synthetic Customer'));
    assert.equal(created.created, true);
    assert.equal(created.revision, 1);
    const again = store.createJob('SYN-JOB-1', snapshot('Changed'));
    assert.equal(again.created, false);
    assert.equal(again.snapshot.customerName, 'Synthetic Customer');
    const edited = snapshot('Synthetic Customer');
    const accepted = store.submit('SYN-JOB-1', { opId: 'op-1', baseRevision: 1, snapshot: edited });
    assert.equal(accepted.status, 'accepted');
    const replay = store.submit('SYN-JOB-1', { opId: 'op-1', baseRevision: 1, snapshot: edited });
    assert.deepEqual(replay, accepted);
    assert.equal(store.readJob('SYN-JOB-1')?.revision, 2);
    const stored = store.putDocument('SYN-JOB-1', {
      id: 'plan-1',
      name: 'synthetic-plan.txt',
      mediaType: 'text/plain',
      byteLength: 0,
      sha256: '',
    }, Buffer.from('synthetic plan\n'));
    const opened = store.readDocument('SYN-JOB-1', 'plan-1');
    assert.equal(opened?.bytes.toString('utf8'), 'synthetic plan\n');
    assert.equal(opened?.document.sha256, stored.sha256);
    assert.equal(store.readJob('SYN-JOB-1')?.history.length, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a damaged jobs file is left in place and an unsafe id is rejected before a write', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-job-store-'));
  try {
    writeFileSync(join(directory, 'jobs.json'), '{');
    const store = createJobStore(directory);
    assert.throws(() => store.createJob('SYN-JOB-1', snapshot('Synthetic Customer')), /store_damaged/);
    assert.equal(readFileSync(join(directory, 'jobs.json'), 'utf8'), '{');
    assert.equal(isStorageId('../outside'), false);
    assert.equal(isStorageId('a/b'), false);
    assert.throws(() => confinedPath(directory, ['..', 'outside']), /invalid_id/);
    assert.throws(() => store.putDocument('SYN-JOB-1', {
      id: 'a/b',
      name: 'synthetic-plan.txt',
      mediaType: 'text/plain',
      byteLength: 1,
      sha256: 'abc',
    }, Buffer.from('x')), /invalid_id/);
    assert.equal(existsSync(join(directory, 'documents')), false);
    assert.throws(() => store.putDocument('SYN-JOB-1', {
      id: 'plan-1',
      name: 'synthetic-plan.txt',
      mediaType: 'text/plain',
      byteLength: 1,
      sha256: 'abc',
    }, Buffer.alloc(maxDocumentBytes + 1)), /document_too_large/);
    assert.equal(existsSync(join(directory, 'documents')), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function seededJob(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-job-rename-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const previous = snapshot('Synthetic Customer');
  assert.equal(store.createJob(previous.jobId, previous).revision, 1);
  const destination = join(directory, 'jobs.json');
  return { store, previous, destination };
}

test('discard still surfaces a cleanup failure when there was no failed byte publication', (t) => {
  const { store, previous } = seededJob(t);
  const bytes = Buffer.from('synthetic attachment bytes');
  const staged = store.stageDocument(previous.jobId, 'test-plan', bytes, hashBytes(bytes));
  const folder = join(store.directory, 'documents', previous.jobId);
  const [stage] = readdirSync(folder);
  assert.ok(stage);
  const temporary = join(folder, stage);
  const cleanup = Object.assign(new Error('stage discard blocked'), { code: 'EPERM' });
  const discard = fs.rmSync;
  const discardMock = t.mock.method(fs, 'rmSync', (target: fs.PathLike, options?: fs.RmOptions) => {
    if (target === temporary) throw cleanup;
    discard(target, options);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => staged.discard(), (error) => error === cleanup);
    assert.deepEqual(readFileSync(temporary), bytes);
  } finally {
    discardMock.mock.restore();
    syncBuiltinESMExports();
  }
  staged.discard();
  assert.equal(existsSync(temporary), false);
});

/** This save's own stage beside jobs.json: `jobs.json.<uuid>.tmp` (see jobs-stage). */
const jobsStagePattern = /^jobs\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
const jobsStages = (destination: string) => readdirSync(join(destination, '..')).filter((name) => jobsStagePattern.test(name) || name.startsWith('.staging-jobs+'));

function renameAttempts(t: TestContext, destination: string, beforeRename: () => void) {
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    assert.equal(join(String(from), '..'), join(destination, '..'));
    assert.match(basename(String(from)), jobsStagePattern);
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

const edit = { opId: 'rename-test-edit', baseRevision: 1, contentHash: 'synthetic-edit' };

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`Jobs saves one revision after a transient ${code} and replays without another rename`, (t) => {
    const { store, previous, destination } = seededJob(t);
    const original = readFileSync(destination);
    const edited = snapshot('Synthetic Customer Updated');
    let failuresLeft = 2;
    let edits = 0;
    const attempts = renameAttempts(t, destination, () => {
      assert.deepEqual(readFileSync(destination), original);
      if (failuresLeft-- > 0) throw Object.assign(new Error('rename locked'), { code });
    });

    const saved = store.apply(previous.jobId, edit, () => {
      edits += 1;
      return edited;
    });
    assert.equal(saved.status, 'accepted');
    assert.equal(saved.replayed, false);
    assert.equal(saved.ack.revision, 2);
    assert.equal(edits, 1);
    assert.equal(attempts.callCount(), 3);
    assert.deepEqual(jobsStages(destination), [], 'no stage or ownership record is left');
    assert.deepEqual(store.readRevision(previous.jobId, 1)?.snapshot, previous);
    assert.deepEqual(store.readJob(previous.jobId)?.snapshot, edited);
    assert.deepEqual(store.readJob(previous.jobId)?.history.map(({ opId, revision }) => [opId, revision]), [[edit.opId, 2]]);

    const replay = store.apply(previous.jobId, edit, () => assert.fail('replay must not run the edit'));
    assert.deepEqual(replay, { ...saved, replayed: true });
    assert.equal(attempts.callCount(), 3);
  });
}

test('an exhausted Jobs rename keeps the exact error and committed bytes, and a fresh store reuses the stage', (t) => {
  const { store, previous, destination } = seededJob(t);
  const original = readFileSync(destination);
  const edited = snapshot('Synthetic Customer Updated');
  const busy = Object.assign(new Error('rename still locked'), { code: 'EBUSY' });
  let locked = true;
  const attempts = renameAttempts(t, destination, () => {
    if (locked) throw busy;
  });

  assert.throws(() => store.apply(previous.jobId, edit, () => edited), (error) => error === busy);
  assert.equal(attempts.callCount(), 5);
  assert.deepEqual(readFileSync(destination), original);
  assert.equal(store.readJob(previous.jobId)?.revision, 1);
  assert.deepEqual(store.readJob(previous.jobId)?.history, []);
  assert.equal(store.readRevision(previous.jobId, 2), null);
  // This save's own stage was removed at once, since Windows allowed it; nothing else was written beside jobs.json.
  assert.deepEqual(jobsStages(destination), []);

  locked = false;
  const reopened = createJobStore(store.directory);
  const saved = reopened.apply(previous.jobId, edit, () => edited);
  assert.equal(saved.status, 'accepted');
  assert.equal(saved.replayed, false);
  assert.equal(saved.ack.revision, 2);
  assert.deepEqual(reopened.readJob(previous.jobId)?.snapshot, edited);
  assert.equal(attempts.callCount(), 6);
  assert.deepEqual(jobsStages(destination), []);
});

test('Jobs does not retry an unrelated rename error', (t) => {
  const { store, previous, destination } = seededJob(t);
  const original = readFileSync(destination);
  const error = Object.assign(new Error('rename failed for another reason'), { code: 'EIO' });
  const attempts = renameAttempts(t, destination, () => { throw error; });
  assert.throws(() => store.apply(previous.jobId, edit, () => snapshot('Synthetic Customer Updated')), (caught) => caught === error);
  assert.equal(attempts.callCount(), 1);
  assert.deepEqual(readFileSync(destination), original);
  assert.deepEqual(jobsStages(destination), []);
});
