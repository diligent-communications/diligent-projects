import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import { createDrawsStore, type DrawsWriteRequest } from './draws-store.ts';

function request(requestId: string): DrawsWriteRequest {
  return { requestId, contentHash: requestId, meta: { actor: { kind: 'person' }, operation: 'synthetic_write', at: '2026-12-02T00:00:00Z' } };
}

function seeded(t: TestContext) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'draws-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createDrawsStore(directory);
  const book = syntheticDrawBook();
  const jobId = book.jobId;
  assert.equal(store.create(jobId, request('create'), () => ({ book, data: null })).status, 'accepted');
  return { store, jobId, destination: join(directory, 'draws.json') };
}

function renameAttempts(t: TestContext, destination: string, beforeRename: () => void) {
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    assert.equal(from, `${destination}.tmp`);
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
  test(`Draws saves one revision after a transient ${code} and replays without publishing again`, (t) => {
    const { store, jobId, destination } = seeded(t);
    const previous = fs.readFileSync(destination);
    const write = { ...request('transient'), baseRevision: 1 };
    let failuresLeft = 2;
    let changes = 0;
    const attempts = renameAttempts(t, destination, () => {
      assert.deepEqual(fs.readFileSync(destination), previous);
      if (failuresLeft-- > 0) throw Object.assign(new Error('rename locked'), { code });
    });

    const result = store.apply(jobId, write, (book) => {
      changes += 1;
      return { book, data: 'saved' };
    });
    assert.equal(result.status, 'accepted');
    assert.equal(result.revision, 2);
    assert.equal(changes, 1);
    assert.equal(attempts.callCount(), 3);
    assert.equal(fs.existsSync(`${destination}.tmp`), false);
    const record = store.read(jobId)!;
    assert.deepEqual(record.history.map(({ requestId, revision }) => [requestId, revision]), [['create', 1], ['transient', 2]]);
    assert.deepEqual(Object.keys(record.journal), ['create', 'transient']);
    const replay = store.apply(jobId, write, () => assert.fail('replay must not rerun the change'));
    assert.equal(replay.status, 'accepted');
    assert.equal(replay.replayed, true);
    assert.equal(replay.revision, 2);
    assert.equal(replay.data, 'saved');
    assert.equal(attempts.callCount(), 3);
  });
}

test('an exhausted Draws rename leaves committed bytes intact and the fixed stage reusable after reopen', (t) => {
  const { store, jobId, destination } = seeded(t);
  const previous = fs.readFileSync(destination);
  const write = { ...request('blocked'), baseRevision: 1 };
  const busy = Object.assign(new Error('rename still locked'), { code: 'EBUSY' });
  let locked = true;
  const attempts = renameAttempts(t, destination, () => {
    if (locked) throw busy;
  });

  assert.throws(() => store.apply(jobId, write, (book) => ({ book, data: 'failed' })), (error) => error === busy);
  assert.equal(attempts.callCount(), 5);
  assert.deepEqual(fs.readFileSync(destination), previous);
  assert.equal(store.read(jobId)?.revision, 1);
  assert.equal(store.read(jobId)?.journal.blocked, undefined);
  assert.ok(fs.existsSync(`${destination}.tmp`));

  locked = false;
  const reopened = createDrawsStore(store.directory);
  const saved = reopened.apply(jobId, write, (book) => ({ book, data: 'accepted after unlock' }));
  assert.equal(saved.status, 'accepted');
  assert.equal(saved.replayed, false);
  assert.equal(saved.revision, 2);
  assert.equal(reopened.read(jobId)?.journal.blocked?.data, 'accepted after unlock');
  assert.equal(attempts.callCount(), 6);
  assert.equal(fs.existsSync(`${destination}.tmp`), false);
});

test('Draws does not retry an unrelated rename error', (t) => {
  const { store, jobId, destination } = seeded(t);
  const previous = fs.readFileSync(destination);
  const error = Object.assign(new Error('rename failed for another reason'), { code: 'EIO' });
  const attempts = renameAttempts(t, destination, () => { throw error; });
  assert.throws(() => store.apply(jobId, { ...request('failed'), baseRevision: 1 }, (book) => ({ book, data: null })), (caught) => caught === error);
  assert.equal(attempts.callCount(), 1);
  assert.deepEqual(fs.readFileSync(destination), previous);
});
