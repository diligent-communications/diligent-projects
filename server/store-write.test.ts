import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import { createDrawsStore } from './draws-store.ts';
import { createJobStore } from './job-store.ts';

const originalLabel = 'Synthetic original';
const editedLabel = 'Synthetic revision';
const requestId = 'synthetic-store-edit';

function jobFixture(directory: string) {
  const jobId = 'SYN-ATOMIC-JOB';
  const store = createJobStore(directory);
  store.createJob(jobId, {
    jobId, customerName: originalLabel, customerPhone: '', siteLabel: 'Synthetic site',
    templateId: 'rough-bid-starter', draft: null, documents: [],
  });
  return {
    write: () => store.apply(jobId, { opId: requestId, baseRevision: 1, contentHash: 'synthetic-customer-edit' },
      (current) => ({ ...current, customerName: editedLabel })),
    saved: () => {
      const job = store.readJob(jobId)!;
      return { revision: job.revision, label: job.snapshot.customerName, edits: job.history.filter((entry) => entry.opId === requestId).length };
    },
  };
}

function drawsFixture(directory: string) {
  const store = createDrawsStore(directory);
  const book = { ...syntheticDrawBook(), jobLabel: originalLabel };
  const meta = { actor: { kind: 'person' as const }, at: '2026-01-02T03:04:05Z' };
  store.create(book.jobId, { requestId: 'synthetic-book', contentHash: 'synthetic-book', meta: { ...meta, operation: 'draws.create_book' } },
    () => ({ book, data: null }));
  return {
    write: () => store.apply(book.jobId, { requestId, baseRevision: 1, contentHash: 'synthetic-book-edit', meta: { ...meta, operation: 'draws.save' } },
      (current) => ({ book: { ...current, jobLabel: editedLabel }, data: null })),
    saved: () => {
      const record = store.read(book.jobId)!;
      return { revision: record.revision, label: record.book.jobLabel, edits: record.history.filter((entry) => entry.requestId === requestId).length };
    },
  };
}

function setup(t: TestContext, file: string, create: typeof jobFixture | typeof drawsFixture, code: string, failures: number) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-atomic-store-'));
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(directory, { recursive: true, force: true });
  });
  const store = create(directory);
  const destination = join(directory, file);
  const original = readFileSync(destination);
  const failure = Object.assign(new Error(`Synthetic ${code} on rename`), { code });
  const sources: string[] = [];
  const waits: number[] = [];
  const rename = fs.renameSync;
  let left = failures;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    assert.equal(to, destination);
    const source = String(from);
    assert.equal(dirname(source), directory);
    assert.match(basename(source), /\.tmp$/);
    assert.deepEqual(readFileSync(destination), original, 'the old file is still readable before publication');
    sources.push(source);
    if (left-- > 0) throw failure;
    return rename(from, to);
  });
  t.mock.method(Atomics, 'wait', (_target: Int32Array, _index: number, _value: number, timeout: number) => {
    waits.push(timeout);
    return 'timed-out';
  });
  syncBuiltinESMExports();
  return { ...store, directory, destination, original, failure, sources, waits, release: () => { left = 0; } };
}

for (const [file, create] of [['jobs.json', jobFixture], ['draws.json', drawsFixture]] as const) {
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    test(`${file} retries ${code} and replays without publishing again`, (t) => {
      const store = setup(t, file, create, code, 2);
      const result = store.write();
      assert.ok(result.status === 'accepted' && !result.replayed);
      assert.deepEqual(store.saved(), { revision: 2, label: editedLabel, edits: 1 });
      assert.equal(store.sources.length, 3);
      assert.equal(new Set(store.sources).size, 1);
      assert.deepEqual(store.waits, [25, 50]);
      assert.deepEqual(readdirSync(store.directory), [file]);

      const replay = store.write();
      assert.ok(replay.status === 'accepted' && replay.replayed);
      assert.equal(store.sources.length, 3, 'a replay skips publication');
      assert.deepEqual(store.saved(), { revision: 2, label: editedLabel, edits: 1 });
    });
  }

  for (const code of ['EPERM', 'EIO']) {
    test(`${file} preserves the previous revision when ${code} prevents publication`, (t) => {
      const store = setup(t, file, create, code, Infinity);
      assert.throws(store.write, (error) => error === store.failure);
      assert.deepEqual(store.waits, code === 'EPERM' ? [25, 50, 100, 200, 400, 800] : []);
      assert.equal(store.sources.length, store.waits.length + 1);
      assert.deepEqual(readFileSync(store.destination), store.original);
      assert.deepEqual(store.saved(), { revision: 1, label: originalLabel, edits: 0 });
      assert.deepEqual(readdirSync(store.directory), [file]);

      store.release();
      const result = store.write();
      assert.ok(result.status === 'accepted' && !result.replayed);
      assert.notEqual(store.sources.at(-1), store.sources[0]);
      assert.deepEqual(store.saved(), { revision: 2, label: editedLabel, edits: 1 });
      assert.deepEqual(readdirSync(store.directory), [file]);
    });
  }
}

test('a locked stage keeps the original error and does not block the next job save', (t) => {
  const store = setup(t, 'jobs.json', jobFixture, 'EBUSY', Infinity);
  const remove = fs.rmSync;
  const write = fs.writeFileSync;
  const open = fs.openSync;
  function assertUnlocked(path: fs.PathLike | number) {
    if (path === store.sources[0]) throw Object.assign(new Error('Synthetic stage lock'), { code: 'EACCES' });
  }
  t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
    assertUnlocked(path);
    return remove(path, options);
  });
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
    assertUnlocked(args[0]);
    return write(...args);
  });
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    assertUnlocked(args[0]);
    return open(...args);
  });
  syncBuiltinESMExports();

  assert.throws(store.write, (error) => error === store.failure);
  const held = store.sources[0]!;
  assert.ok(existsSync(held));
  assert.deepEqual(store.saved(), { revision: 1, label: originalLabel, edits: 0 });
  store.release();
  assert.equal(store.write().status, 'accepted');
  assert.notEqual(store.sources.at(-1), held);
  assert.deepEqual(store.saved(), { revision: 2, label: editedLabel, edits: 1 });
});
