import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
    write: (baseRevision = 1, opId = requestId, label = editedLabel) => store.apply(jobId,
      { opId, baseRevision, contentHash: label }, (current) => ({ ...current, customerName: label })),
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
    write: (baseRevision = 1, opId = requestId, label = editedLabel) => store.apply(book.jobId,
      { requestId: opId, baseRevision, contentHash: label, meta: { ...meta, operation: 'draws.save' } },
      (current) => ({ book: { ...current, jobLabel: label }, data: null })),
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
  let published = original;
  let left = failures;
  const renameMock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    assert.equal(to, destination);
    const source = String(from);
    assert.equal(dirname(source), directory);
    assert.match(basename(source), /\.tmp$/);
    assert.deepEqual(readFileSync(destination), published, 'the old file is still readable before publication');
    sources.push(source);
    if (left-- > 0) throw failure;
    rename(from, to);
    published = readFileSync(destination);
  });
  t.mock.method(Atomics, 'wait', (_target: Int32Array, _index: number, _value: number, timeout: number) => {
    waits.push(timeout);
    return 'timed-out';
  });
  syncBuiltinESMExports();
  return { ...store, directory, destination, original, failure, sources, waits, renameMock, release: () => { left = 0; } };
}

function saveInFreshProcess(directory: string, file: string) {
  const entry = file === 'jobs.json' ? './job-store.ts' : './draws-store.ts';
  const script = `
    import assert from 'node:assert/strict';
    import * as stores from ${JSON.stringify(new URL(entry, import.meta.url).href)};
    const [directory, file, requestId, label] = process.argv.slice(1);
    let result;
    if (file === 'jobs.json') {
      const store = stores.createJobStore(directory);
      result = store.apply('SYN-ATOMIC-JOB', { opId: requestId, baseRevision: 1, contentHash: label },
        (current) => ({ ...current, customerName: label }));
    } else {
      const store = stores.createDrawsStore(directory);
      const [jobId] = store.jobIds();
      const meta = { actor: { kind: 'person' }, operation: 'draws.save', at: '2026-01-02T03:04:05Z' };
      result = store.apply(jobId, { requestId, baseRevision: 1, contentHash: label, meta },
        (current) => ({ book: { ...current, jobLabel: label }, data: null }));
    }
    assert.ok(result.status === 'accepted' && !result.replayed);
  `;
  const child = spawnSync(process.execPath,
    ['--experimental-strip-types', '--input-type=module', '--eval', script, directory, file, requestId, editedLabel],
    { encoding: 'utf8', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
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

  test(`${file} reclaims its failed stage after unlock while preserving other files`, (t) => {
    const store = setup(t, file, create, 'EBUSY', Infinity);
    const otherStage = `${store.destination}.01234567-89ab-4def-8123-456789abcdef.tmp`;
    const otherBytes = 'Synthetic stage owned by another writer';
    writeFileSync(otherStage, otherBytes);
    const remove = fs.rmSync;
    const open = fs.openSync;
    let locked = true;
    const cleanup: string[] = [];
    function assertUnlocked(path: fs.PathLike) {
      if (locked && path === store.sources[0]) throw Object.assign(new Error('Synthetic stage lock'), { code: 'EACCES' });
    }
    t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
      cleanup.push(String(path));
      assertUnlocked(path);
      return remove(path, options);
    });
    t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
      assertUnlocked(args[0]);
      return open(...args);
    });
    syncBuiltinESMExports();

    assert.throws(store.write, (error) => error === store.failure);
    const held = store.sources[0]!;
    const receipt = `${held}.failed.tmp`;
    assert.ok(existsSync(held));
    assert.ok(existsSync(receipt));
    assert.deepEqual(readFileSync(store.destination), store.original);
    assert.deepEqual(store.saved(), { revision: 1, label: originalLabel, edits: 0 });

    store.release();
    assert.equal(store.write().status, 'accepted');
    assert.notEqual(store.sources.at(-1), held);
    assert.ok(existsSync(held), 'the stage is still locked while another save succeeds');
    assert.deepEqual(store.saved(), { revision: 2, label: editedLabel, edits: 1 });

    locked = false;
    const label = 'Synthetic later revision';
    assert.equal(store.write(2, 'synthetic-store-edit-2', label).status, 'accepted');
    assert.equal(existsSync(held), false);
    assert.equal(existsSync(receipt), false);
    assert.deepEqual(cleanup, [held, held, held, receipt]);
    assert.equal(readFileSync(otherStage, 'utf8'), otherBytes);
    assert.deepEqual(store.saved(), { revision: 3, label, edits: 1 });
  });

  test(`${file} reclaims a failed stage in a fresh process without touching an active write`, (t) => {
    const store = setup(t, file, create, 'EBUSY', Infinity);
    const remove = fs.rmSync;
    let locked = true;
    t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
      if (locked && path === store.sources[0]) throw Object.assign(new Error('Synthetic stage lock'), { code: 'EACCES' });
      return remove(path, options);
    });
    syncBuiltinESMExports();
    assert.throws(store.write, (error) => error === store.failure);
    const held = store.sources[0]!;
    assert.ok(existsSync(held));
    assert.deepEqual(readFileSync(store.destination), store.original);
    assert.deepEqual(store.saved(), { revision: 1, label: originalLabel, edits: 0 });

    const otherStage = `${store.destination}.01234567-89ab-4def-8123-456789abcdef.tmp`;
    writeFileSync(otherStage, 'Synthetic unrelated stage');
    // A receipt-shaped file with a different file identity doesn't authorize deleting this stage.
    writeFileSync(`${otherStage}.failed.tmp`, 'projects-store-stage/v1:0:0:0\n');
    locked = false;
    const stopActiveWrite = Object.assign(new Error('Stop the stale test write'), { code: 'EIO' });
    store.renameMock.mock.mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
      assert.equal(to, store.destination);
      assert.notEqual(from, held);
      const activeBytes = readFileSync(from);
      saveInFreshProcess(store.directory, file);
      assert.deepEqual(readFileSync(from), activeBytes, 'the other writer still owns its stage');
      assert.equal(existsSync(held), false);
      assert.equal(existsSync(`${held}.failed.tmp`), false);
      assert.equal(readFileSync(otherStage, 'utf8'), 'Synthetic unrelated stage');
      throw stopActiveWrite;
    });
    // Pause this actual store write at rename while a separate process saves and reclaims the earlier failure.
    assert.throws(() => store.write(1, 'active-writer', 'Synthetic in-flight revision'), (error) => error === stopActiveWrite);
    assert.deepEqual(store.saved(), { revision: 2, label: editedLabel, edits: 1 });
  });
}
