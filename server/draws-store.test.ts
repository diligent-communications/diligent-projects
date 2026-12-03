import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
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

/** This save's own stage beside draws.json: `draws.json.<uuid>.tmp` (see jobs-stage). */
const drawsStagePattern = /^draws\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
const drawsStages = (destination: string) => fs.readdirSync(join(destination, '..')).filter((name) => drawsStagePattern.test(name) || name.startsWith('.staging-draws+'));

function renameAttempts(t: TestContext, destination: string, beforeRename: () => void) {
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    assert.equal(join(String(from), '..'), join(destination, '..'));
    assert.match(basename(String(from)), drawsStagePattern);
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
    assert.deepEqual(drawsStages(destination), [], 'no stage or ownership record is left');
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
  // This save's own stage was removed at once, since Windows allowed it; nothing else was written beside draws.json.
  assert.deepEqual(drawsStages(destination), []);

  locked = false;
  const reopened = createDrawsStore(store.directory);
  const saved = reopened.apply(jobId, write, (book) => ({ book, data: 'accepted after unlock' }));
  assert.equal(saved.status, 'accepted');
  assert.equal(saved.replayed, false);
  assert.equal(saved.revision, 2);
  assert.equal(reopened.read(jobId)?.journal.blocked?.data, 'accepted after unlock');
  assert.equal(attempts.callCount(), 6);
  assert.deepEqual(drawsStages(destination), []);
});

test('Draws does not retry an unrelated rename error', (t) => {
  const { store, jobId, destination } = seeded(t);
  const previous = fs.readFileSync(destination);
  const error = Object.assign(new Error('rename failed for another reason'), { code: 'EIO' });
  const attempts = renameAttempts(t, destination, () => { throw error; });
  assert.throws(() => store.apply(jobId, { ...request('failed'), baseRevision: 1 }, (book) => ({ book, data: null })), (caught) => caught === error);
  assert.equal(attempts.callCount(), 1);
  assert.deepEqual(fs.readFileSync(destination), previous);
  assert.equal((error as { drawsSaveHeld?: unknown }).drawsSaveHeld, undefined, 'only a sharing-class error is marked');
});

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`an exhausted draws.json replacement marks the same ${code} error drawsSaveHeld, privately, and saves nothing`, (t) => {
    const { store, jobId, destination } = seeded(t);
    const previous = fs.readFileSync(destination);
    const held = Object.assign(new Error(`rename still held by ${code}`), { code });
    const attempts = renameAttempts(t, destination, () => { throw held; });
    assert.throws(() => store.apply(jobId, { ...request('held'), baseRevision: 1 }, (book) => ({ book, data: null })), (error) => error === held);
    assert.equal(attempts.callCount(), 5);
    assert.equal((held as { drawsSaveHeld?: unknown }).drawsSaveHeld, true);
    assert.equal(Object.keys(held).includes('drawsSaveHeld'), false, 'not enumerable, so it never reaches an answer');
    assert.deepEqual(fs.readFileSync(destination), previous);
    assert.equal(store.read(jobId)?.journal.held, undefined);
  });
}

test('a draws.json temp-file write error is not marked drawsSaveHeld and is not retried', (t) => {
  const { store, jobId, destination } = seeded(t);
  const previous = fs.readFileSync(destination);
  const open = fs.openSync;
  const stageError = Object.assign(new Error('temp write held'), { code: 'EBUSY' });
  // Each save creates its own stage `draws.json.<uuid>.tmp`; refuse creating it.
  const mocked = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (drawsStagePattern.test(basename(String(args[0])))) throw stageError;
    return open(...args);
  });
  const attempts = renameAttempts(t, destination, () => {});
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  assert.throws(() => store.apply(jobId, { ...request('stage'), baseRevision: 1 }, (book) => ({ book, data: null })), (error) => error === stageError);
  assert.equal(attempts.callCount(), 0);
  assert.equal((stageError as { drawsSaveHeld?: unknown }).drawsSaveHeld, undefined);
  assert.deepEqual(fs.readFileSync(destination), previous);
});

// ---------------------------------------------------------------------------------------------------------------
// Bill document publication while Windows still holds its stage

const billBytes = Buffer.from('%PDF-1.4 synthetic bill document\n');
const billSha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function billStore(t: TestContext) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'projects-bill-document-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createDrawsStore(directory);
  return { store, destination: (bytes: Uint8Array) => join(directory, 'bill-documents', 'job-synthetic-1', billSha(bytes)) };
}

const billStagePattern = /^[0-9a-f]{64}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

/** The stage-named files beside the document: none is left once a publish succeeds or its stage could be removed. */
function billStages(destination: string) {
  const folder = join(destination, '..');
  return fs.existsSync(folder) ? fs.readdirSync(folder).filter((name) => name.endsWith('.tmp')) : [];
}

/** Count renames onto the bill document path; `decide` names the code to fail with, or null. Records each stage used. */
function heldBillRename(t: TestContext, destination: string, decide: (attempt: number) => string | null) {
  const realRename = fs.renameSync;
  let attempts = 0;
  const stages: string[] = [];
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === destination) {
      // This attempt's own stage: the document's digest, then a fresh UUID, beside the document.
      assert.equal(join(String(from), '..'), join(destination, '..'));
      assert.match(basename(String(from)), billStagePattern);
      assert.ok(basename(String(from)).startsWith(`${basename(destination)}.`));
      if (stages.at(-1) !== String(from)) stages.push(String(from));
      attempts += 1;
      const code = decide(attempts);
      if (code) throw Object.assign(new Error(`synthetic ${code} publishing a bill document`), { code, syscall: 'rename' });
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return { attempts: () => attempts, stages: () => stages };
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`a bill document held by ${code} briefly is published once and reads back`, (t) => {
    const { store, destination } = billStore(t);
    const rename = heldBillRename(t, destination(billBytes), (attempt) => (attempt <= 2 ? code : null));
    assert.equal(store.writeBillDocument('job-synthetic-1', billBytes), billSha(billBytes));
    assert.equal(rename.attempts(), 3);
    assert.equal(rename.stages().length, 1, 'one stage for the whole bounded retry');
    assert.deepEqual(Buffer.from(store.readBillDocument('job-synthetic-1', billSha(billBytes))!), billBytes);
    assert.deepEqual(billStages(destination(billBytes)), []);
  });

  test(`a bill document held by ${code} on every attempt is document_write_busy with the exact cause, then publishes after release`, (t) => {
    const { store, destination } = billStore(t);
    const path = destination(billBytes);
    let held = true;
    let thrown: NodeJS.ErrnoException | undefined;
    const rename = heldBillRename(t, path, () => (held ? code : null));
    assert.throws(() => store.writeBillDocument('job-synthetic-1', billBytes), (error) => {
      const cause = (error as Error & { cause?: NodeJS.ErrnoException }).cause;
      thrown = cause;
      return (error as Error).message === 'document_write_busy' && cause?.code === code && cause.message === `synthetic ${code} publishing a bill document`;
    });
    assert.ok(thrown);
    assert.equal(rename.attempts(), 5, 'the shared bounded schedule');
    assert.equal(fs.existsSync(path), false, 'nothing was published');
    assert.deepEqual(billStages(path), [], 'the verified stage was removed, since Windows allowed it');
    assert.equal(store.readBillDocument('job-synthetic-1', billSha(billBytes)), null);

    held = false;
    assert.equal(store.writeBillDocument('job-synthetic-1', billBytes), billSha(billBytes));
    assert.equal(rename.attempts(), 6);
    assert.equal(rename.stages().length, 2, 'the retry staged under its own name');
    assert.deepEqual(Buffer.from(store.readBillDocument('job-synthetic-1', billSha(billBytes))!), billBytes);
    assert.deepEqual(billStages(path), []);
  });
}

test('another bill document rename error gets one attempt and keeps its own error', (t) => {
  const { store, destination } = billStore(t);
  const rename = heldBillRename(t, destination(billBytes), () => 'EIO');
  assert.throws(() => store.writeBillDocument('job-synthetic-1', billBytes),
    (error) => (error as NodeJS.ErrnoException).code === 'EIO' && (error as Error).message === 'synthetic EIO publishing a bill document');
  assert.equal(rename.attempts(), 1);
  assert.deepEqual(billStages(destination(billBytes)), [], 'its verified stage is removed too');
});

test('a sharing-class failure creating the bill document stage keeps its own error, with no rename and no stage', (t) => {
  const { store, destination } = billStore(t);
  const path = destination(billBytes);
  const rename = heldBillRename(t, path, () => null);
  const realOpen = fs.openSync;
  const held = Object.assign(new Error('synthetic EBUSY creating a bill document stage'), { code: 'EBUSY', syscall: 'open' });
  const stub = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (billStagePattern.test(basename(String(args[0])))) throw held;
    return realOpen(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  assert.throws(() => store.writeBillDocument('job-synthetic-1', billBytes), (error) => error === held);
  assert.equal(rename.attempts(), 0);
  assert.equal(fs.existsSync(path), false);
  assert.deepEqual(billStages(path), []);
});

test('an existing bill document is reused when it verifies and refused, never replaced, when it is damaged', (t) => {
  const { store, destination } = billStore(t);
  const path = destination(billBytes);
  const rename = heldBillRename(t, path, () => 'EPERM');
  fs.mkdirSync(join(path, '..'), { recursive: true });
  fs.writeFileSync(path, billBytes);
  assert.equal(store.writeBillDocument('job-synthetic-1', billBytes), billSha(billBytes));
  fs.writeFileSync(path, 'damaged synthetic bytes');
  assert.throws(() => store.writeBillDocument('job-synthetic-1', billBytes), (error) => (error as Error).message === 'document_write_unverified');
  assert.equal(fs.readFileSync(path, 'utf8'), 'damaged synthetic bytes', 'the damaged file is not replaced');
  assert.equal(rename.attempts(), 0, 'no rename is attempted onto an existing document');
});
