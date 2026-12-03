import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import fs, {
  appendFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Actor, JobDocument } from '../src/jobs/revision.ts';
import { recoverAttachmentStages } from './attachment-stage.ts';
import { backupManifest } from './backup.ts';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { httpStatus, OperationFailure, runOperation, saveAppSnapshot, storeDocument, type OperationAnswer } from './operations.ts';

const agent: Actor = { kind: 'agent', label: 'Synthetic agent' };
const at = '2026-12-02T12:00:00.000Z';
const jobA = 'SYN-CUSTODY-A';
const jobB = 'SYN-CUSTODY-B';
const caseless = process.platform === 'win32' || process.platform === 'darwin';
const stageName = /^\.staging-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const sharing = (message: string, code = 'EPERM') => Object.assign(new Error(message), { code });

function ok(answer: OperationAnswer) {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as Record<string, unknown>;
}

function refused(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false, `${answer.operation} should be refused with ${code}`);
  if (!answer.ok) assert.equal(answer.error.code, code);
}

/** A document the reads and the app's /draft must not accept: read, download path, and draft adoption all refuse it. */
function assertNotStored(f: ReturnType<typeof custody>, jobId: string, record: JobDocument) {
  const jobsBefore = f.jobs();
  assert.equal(f.store.readDocument(jobId, record.id), null);
  refused(f.call('document.read', { jobId, documentId: record.id }), 'unknown_document');
  const saved = f.store.readJob(jobId)!;
  assert.throws(() => saveAppSnapshot(f.store, jobId, {
    opId: `draft-${record.id}-${saved.revision}`, baseRevision: saved.revision, snapshot: { ...saved.snapshot, documents: [...saved.snapshot.documents, record] },
  }, { kind: 'person' }), (error) => error instanceof OperationFailure);
  assert.deepEqual(f.jobs(), jobsBefore);
}

function custody(t: TestContext, jobs = [jobA, jobB]) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-attachment-custody-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, agent, () => at);
  for (const jobId of jobs) ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  const folder = (jobId: string) => join(directory, 'documents', jobId);
  return {
    directory, store, call, folder,
    attach: (jobId: string, documentId: string, bytes: Buffer, requestId: string, baseRevision = 1, name = 'plan.txt') => call('document.attach', {
      jobId, baseRevision, requestId, documentId, name, mediaType: 'text/plain', bytesBase64: bytes.toString('base64'),
    }),
    upload: (jobId: string, documentId: string, bytes: Buffer, name = 'plan.txt') => storeDocument(store, jobId, {
      id: documentId, name, mediaType: 'text/plain', byteLength: 0, sha256: '',
    }, bytes),
    intents: () => readdirSync(directory).filter((name) => name.startsWith('.staging-intent+')).sort(),
    stages: (jobId: string) => (existsSync(folder(jobId)) ? readdirSync(folder(jobId)).filter((name) => stageName.test(name)) : []),
    files: (jobId: string) => readdirSync(folder(jobId)).sort(),
    jobs: () => readFileSync(join(directory, 'jobs.json')),
    revision: (jobId: string) => store.readJob(jobId)!.revision,
  };
}

/**
 * A sharing violation that outlasts the bounded attempts is the retryable refusal: HTTP 423 attachment_publication_busy.
 * The app route's call throws it with the original rename error kept as its cause; the catalog answers it.
 */
function assertBusy(send: () => unknown, cause: Error) {
  let answer: unknown;
  try {
    answer = send();
  } catch (error) {
    assert.ok(error instanceof OperationFailure && error.code === 'attachment_publication_busy', String(error));
    assert.equal((error as Error & { cause?: unknown }).cause, cause, 'the original rename error is kept as the cause');
    return;
  }
  const refusal = answer as OperationAnswer;
  assert.equal(refusal.ok, false, JSON.stringify(refusal));
  if (!refusal.ok) assert.equal(refusal.error.code, 'attachment_publication_busy');
  assert.equal(httpStatus(refusal), 423);
}

/** Swap one fs export for the rest of the test or until released. */
function intercept<K extends 'renameSync' | 'rmSync' | 'readFileSync' | 'lstatSync' | 'openSync' | 'writeFileSync'>(t: TestContext, name: K, replace: (original: typeof fs[K]) => typeof fs[K]) {
  const original = fs[name];
  const mocked = t.mock.method(fs, name, replace(original) as never);
  syncBuiltinESMExports();
  let active = true;
  const release = () => {
    if (!active) return;
    active = false;
    mocked.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(release);
  return release;
}

/** Windows holds the stage: the byte rename and the stage's removal both fail until released. */
function holdStage(t: TestContext, destination: string) {
  let stage: string | undefined;
  const publication = sharing('synthetic sharing violation on rename');
  const releaseRename = intercept(t, 'renameSync', (rename) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === destination) {
      stage = String(from);
      throw publication;
    }
    rename(from, to);
  }) as typeof rename);
  const releaseRemove = intercept(t, 'rmSync', (remove) => ((target: fs.PathLike, options?: fs.RmOptions) => {
    if (stage && String(target) === stage) throw sharing('synthetic stage still open', 'EBUSY');
    remove(target, options);
  }) as typeof remove);
  return {
    publication,
    stage: () => stage!,
    release() {
      releaseRename();
      releaseRemove();
    },
  };
}

/** The metadata record's single rename fails. */
function failRecord(t: TestContext, record: string) {
  const failure = sharing('synthetic record rename locked', 'EBUSY');
  const release = intercept(t, 'renameSync', (rename) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === record) throw failure;
    rename(from, to);
  }) as typeof rename);
  return { failure, release };
}

for (const route of ['app upload', 'document.attach'] as const) {
  test(`${route}: an exhausted byte rename keeps its stage under custody, and recovery after unlock lets the same request save once`, (t) => {
    const f = custody(t);
    const bytes = Buffer.from('synthetic plan bytes\n');
    const destination = join(f.folder(jobA), 'plan');
    const jobsBefore = f.jobs();
    const send = () => (route === 'app upload' ? f.upload(jobA, 'plan', bytes) : f.attach(jobA, 'plan', bytes, 'attach-plan'));
    const held = holdStage(t, destination);

    assertBusy(send, held.publication);
    assert.deepEqual(readFileSync(held.stage()), bytes);
    assert.equal(f.intents().length, 1);
    assert.equal(existsSync(destination), false);
    assert.equal(existsSync(`${destination}.json`), false);
    assert.deepEqual(f.jobs(), jobsBefore);
    // Still held: recovery verifies the stage but cannot remove it, and keeps its intent.
    assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 0, kept: 0, failed: 1 });
    assert.equal(existsSync(held.stage()), true);
    assert.equal(f.intents().length, 1);

    held.release();
    assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 1, kept: 0, failed: 0 });
    assert.equal(existsSync(held.stage()), false);
    assert.deepEqual(f.intents(), []);

    const saved = send();
    if (route === 'document.attach') {
      const result = ok(saved as OperationAnswer);
      assert.equal(result.revision, 2);
      const replay = ok(send() as OperationAnswer);
      assert.deepEqual([replay.revision, replay.replayed], [2, true]);
      assert.equal(f.revision(jobA), 2);
    } else {
      assert.equal((saved as JobDocument).sha256, digest(bytes));
      assert.deepEqual(send(), saved);
      assert.deepEqual(f.jobs(), jobsBefore);
    }
    assert.deepEqual(f.files(jobA), ['plan', 'plan.json']);
    assert.deepEqual(f.intents(), []);
  });

  test(`${route}: the original inspection error stands when its stage cannot be removed`, (t) => {
    const f = custody(t);
    const bytes = Buffer.from('synthetic inspected bytes\n');
    const record = join(f.folder(jobA), 'plan.json');
    const inspection = sharing('synthetic record inspection failed', 'EIO');
    let failRead = true;
    const releaseRead = intercept(t, 'lstatSync', (inspect) => ((path: fs.PathLike, options?: unknown) => {
      if (failRead && path === record) throw inspection;
      return inspect(path, options as never);
    }) as typeof inspect);
    const releaseRemove = intercept(t, 'rmSync', (remove) => ((target: fs.PathLike, options?: fs.RmOptions) => {
      if (stageName.test(basename(String(target)))) throw sharing('synthetic stage still open', 'EBUSY');
      remove(target, options);
    }) as typeof remove);
    const send = () => (route === 'app upload' ? f.upload(jobA, 'plan', bytes) : f.attach(jobA, 'plan', bytes, 'attach-plan'));

    assert.throws(send, (error) => error === inspection);
    assert.equal(f.stages(jobA).length, 1);
    assert.equal(f.intents().length, 1);
    assert.equal(f.revision(jobA), 1);

    failRead = false;
    releaseRead();
    releaseRemove();
    assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 1, kept: 0, failed: 0 });
    send();
    assert.deepEqual(f.files(jobA), ['plan', 'plan.json']);
    assert.equal(f.revision(jobA), route === 'app upload' ? 1 : 2);
  });
}

test('a torn or unreadable intent for another destination does not stop exact repeats in the same job or another job', (t) => {
  const f = custody(t);
  const plan = Buffer.from('synthetic saved plan\n');
  assert.equal(ok(f.attach(jobA, 'plan', plan, 'attach-plan')).revision, 2);
  const uploadedB = f.upload(jobB, 'plan', plan);

  // An interrupted upload of another document in each job leaves its stage under an intent.
  for (const jobId of [jobA, jobB]) {
    const held = holdStage(t, join(f.folder(jobId), 'other'));
    assertBusy(() => f.upload(jobId, 'other', Buffer.from(`synthetic other bytes for ${jobId}\n`)), held.publication);
    held.release();
  }
  const [first, second] = f.intents();
  assert.ok(first && second);
  // Tear one intent, and deny reading the other.
  const torn = join(f.directory, first);
  writeFileSync(torn, readFileSync(torn).subarray(0, 40));
  const denied = join(f.directory, second);
  let deniedReads = 0;
  intercept(t, 'readFileSync', (read) => ((path: fs.PathOrFileDescriptor, options?: unknown) => {
    if (path === denied) {
      deniedReads += 1;
      throw sharing('synthetic intent read denied', 'EACCES');
    }
    return read(path, options as never);
  }) as typeof read);
  const jobsBefore = f.jobs();
  const savedA = readFileSync(join(f.folder(jobA), 'plan.json'));

  // Exact app repeats in both jobs, the catalog's replay, and a new attachment in the same job.
  assert.deepEqual(f.upload(jobA, 'plan', plan), f.store.readDocument(jobA, 'plan')!.document);
  assert.deepEqual(f.upload(jobB, 'plan', plan), uploadedB);
  const replay = ok(f.attach(jobA, 'plan', plan, 'attach-plan'));
  assert.deepEqual([replay.revision, replay.replayed], [2, true]);
  assert.deepEqual(f.jobs(), jobsBefore);
  assert.equal(ok(f.attach(jobA, 'plan-2', Buffer.from('synthetic second plan\n'), 'attach-plan-2', 2)).revision, 3);
  assert.equal(deniedReads, 0, 'an unrelated intent is never read');
  assert.deepEqual(readFileSync(join(f.folder(jobA), 'plan.json')), savedA);

  // Recovery keeps the torn intent and counts the unreadable one; both stages stay.
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 0, kept: 1, failed: 1 });
  assert.deepEqual(f.intents(), [first, second]);
  assert.equal(f.stages(jobA).length + f.stages(jobB).length, 2);
});

test('an intent holding the record path refuses the other document, and keeps saved bytes and revisions', (t) => {
  const f = custody(t);
  const folder = f.folder(jobA);
  const plan = Buffer.from('synthetic plan bytes\n');
  const planRecord: JobDocument = { id: 'plan', name: 'plan.txt', mediaType: 'text/plain', byteLength: plan.length, sha256: digest(plan) };
  // The other document's bytes are exactly the record this document would have written.
  const competing = Buffer.from(`${JSON.stringify(planRecord)}\n`);

  const first = failRecord(t, join(folder, 'plan.json'));
  assertBusy(() => f.attach(jobA, 'plan', plan, 'attach-plan'), first.failure);
  first.release();
  const second = failRecord(t, join(folder, 'plan.json.json'));
  assertBusy(() => f.attach(jobA, 'plan.json', competing, 'attach-plan-json', 1, 'plan-record.txt'), second.failure);
  second.release();
  assert.deepEqual(readFileSync(join(folder, 'plan.json')), competing);
  // Recovery does not take those bytes as `plan`'s record either: both intents stay, and only the record temps go.
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 0, kept: 2, failed: 0 });
  assert.deepEqual(f.files(jobA), ['plan', 'plan.json']);
  const jobsBefore = f.jobs();
  const filesBefore = f.files(jobA);
  const intents = f.intents();
  assert.equal(intents.length, 2);
  const unchanged = () => {
    assert.deepEqual(readFileSync(join(folder, 'plan')), plan);
    assert.deepEqual(readFileSync(join(folder, 'plan.json')), competing);
    assert.deepEqual(f.jobs(), jobsBefore);
    assert.equal(f.revision(jobA), 1);
    assert.deepEqual(f.files(jobA), filesBefore);
    assert.deepEqual(f.intents(), intents);
  };

  // The other document's published bytes are never taken as this document's record: not by a repeat, a read, a
  // download or the app's draft.
  refused(f.attach(jobA, 'plan', plan, 'attach-plan'), 'document_id_exists');
  assert.throws(() => f.upload(jobA, 'plan', plan), (error) => error instanceof OperationFailure && error.code === 'document_id_exists');
  assertNotStored(f, jobA, planRecord);
  unchanged();

  // Which intent holds it: a torn one is refused, and one that cannot be read throws its own error.
  const holder = intents.map((name) => join(f.directory, name)).find((path) => readFileSync(path, 'utf8').includes('"documentId":"plan.json"'))!;
  const whole = readFileSync(holder);
  writeFileSync(holder, whole.subarray(0, 50));
  refused(f.attach(jobA, 'plan', plan, 'attach-plan'), 'document_id_exists');
  writeFileSync(holder, whole);
  const denied = sharing('synthetic intent read denied', 'EACCES');
  const releaseRead = intercept(t, 'readFileSync', (read) => ((path: fs.PathOrFileDescriptor, options?: unknown) => {
    if (path === holder) throw denied;
    return read(path, options as never);
  }) as typeof read);
  assert.throws(() => f.attach(jobA, 'plan', plan, 'attach-plan'), (error) => error === denied);
  releaseRead();
  unchanged();

  // The owner of those bytes finishes its own record with its same request.
  assert.equal(ok(f.attach(jobA, 'plan.json', competing, 'attach-plan-json', 1, 'plan-record.txt')).revision, 2);
  assert.equal(f.store.readDocument(jobA, 'plan.json')!.document.name, 'plan-record.txt');

  // The listener retires its earlier attempt's intent; its own saved record still shows those bytes are
  // `plan.json`'s, not `plan`'s record.
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 1, kept: 1, failed: 0 });
  assert.equal(f.intents().length, 1);
  const savedJobs = f.jobs();
  refused(f.attach(jobA, 'plan', plan, 'attach-plan', 2), 'document_id_exists');
  assert.throws(() => f.upload(jobA, 'plan', plan), (error) => error instanceof OperationFailure && error.code === 'document_id_exists');
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 0, kept: 1, failed: 0 });
  assert.equal(f.intents().length, 1, '`plan` keeps its intent: its bytes still have no record of their own');
  assert.deepEqual(readFileSync(join(folder, 'plan.json')), competing);
  assert.deepEqual(f.jobs(), savedJobs);
  assertNotStored(f, jobA, planRecord);
  // The completed attachment keeps its ordinary ownership: its exact repeat and its catalog replay still succeed.
  assert.equal(f.upload(jobA, 'plan.json', competing, 'plan-record.txt').name, 'plan-record.txt');
  const replay = ok(f.attach(jobA, 'plan.json', competing, 'attach-plan-json', 1, 'plan-record.txt'));
  assert.deepEqual([replay.revision, replay.replayed], [2, true]);
});

test('a saved record is never taken as another document\'s bytes, and record-less bytes need their own intent', (t) => {
  const f = custody(t);
  const folder = f.folder(jobA);
  const plan = Buffer.from('synthetic plan bytes\n');
  assert.equal(ok(f.attach(jobA, 'plan', plan, 'attach-plan')).revision, 2);
  const record = readFileSync(join(folder, 'plan.json'));
  assert.deepEqual(f.intents(), []);
  const jobsBefore = f.jobs();

  // No fault anywhere: `plan.json` offered with exactly `plan`'s record as its bytes is refused on both routes.
  refused(f.attach(jobA, 'plan.json', record, 'attach-plan-json', 2, 'plan-record.txt'), 'document_id_exists');
  assert.throws(() => f.upload(jobA, 'plan.json', record, 'plan-record.txt'), (error) => error instanceof OperationFailure && error.code === 'document_id_exists');
  assert.deepEqual(f.files(jobA), ['plan', 'plan.json']);
  assert.deepEqual(readFileSync(join(folder, 'plan.json')), record);
  assert.deepEqual(f.jobs(), jobsBefore);
  assert.equal(f.store.readDocument(jobA, 'plan.json'), null);
  assert.deepEqual(f.store.readDocument(jobA, 'plan')!.bytes, plan);

  // Bytes left without a record by an older version have no intent to show whose they are: they are kept, not claimed.
  const older = Buffer.from('synthetic bytes an older version left without a record\n');
  writeFileSync(join(folder, 'older'), older);
  assert.throws(() => f.upload(jobA, 'older', older), (error) => error instanceof OperationFailure && error.code === 'document_id_exists');
  assert.deepEqual(f.files(jobA), ['older', 'plan', 'plan.json']);
  assert.deepEqual(readFileSync(join(folder, 'older')), older);
});

test('a damaged intent in the slot whose record path is this byte path stops the repair until it is resolved', (t) => {
  const f = custody(t);
  const folder = f.folder(jobA);
  const payload = Buffer.from('synthetic payload named like a record\n');
  // An interrupted `plan` upload leaves an intent in `plan`'s slot, which is later torn.
  const held = holdStage(t, join(folder, 'plan'));
  assertBusy(() => f.upload(jobA, 'plan', Buffer.from('synthetic plan bytes\n')), held.publication);
  held.release();
  const blocked = failRecord(t, join(folder, 'plan.json.json'));
  assertBusy(() => f.attach(jobA, 'plan.json', payload, 'attach-plan-json'), blocked.failure);
  blocked.release();
  const torn = f.intents().map((name) => join(f.directory, name)).find((path) => readFileSync(path, 'utf8').includes('"documentId":"plan"'))!;
  const whole = readFileSync(torn);
  writeFileSync(torn, whole.subarray(0, 30));

  refused(f.attach(jobA, 'plan.json', payload, 'attach-plan-json'), 'document_id_exists');
  assert.equal(existsSync(join(folder, 'plan.json.json')), false);
  assert.deepEqual(readFileSync(join(folder, 'plan.json')), payload);
  assert.equal(f.revision(jobA), 1);

  writeFileSync(torn, whole);
  assert.equal(ok(f.attach(jobA, 'plan.json', payload, 'attach-plan-json')).revision, 2);
});

test('a failed record rename keeps the bytes under their intent until the same request saves the record', (t) => {
  const f = custody(t);
  const folder = f.folder(jobA);
  const plan = Buffer.from('synthetic plan bytes\n');
  const blocked = failRecord(t, join(folder, 'plan.json'));
  assertBusy(() => f.attach(jobA, 'plan', plan, 'attach-plan'), blocked.failure);
  blocked.release();
  const leftover = readdirSync(folder).filter((name) => name.startsWith('.meta-'));
  assert.equal(leftover.length, 1);
  assert.equal(f.intents().length, 1);

  // Recovery removes the leftover record temp, which records exactly these bytes, and keeps the intent for the bytes.
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 0, kept: 1, failed: 0 });
  assert.deepEqual(f.files(jobA), ['plan']);
  assert.equal(f.intents().length, 1);

  assert.equal(ok(f.attach(jobA, 'plan', plan, 'attach-plan')).revision, 2);
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 1, kept: 0, failed: 0 });
  assert.deepEqual(f.intents(), []);
  const replay = ok(f.attach(jobA, 'plan', plan, 'attach-plan'));
  assert.deepEqual([replay.revision, replay.replayed], [2, true]);
  assert.deepEqual(f.files(jobA), ['plan', 'plan.json']);
  assert.deepEqual(f.store.readJob(jobA)!.history.map(({ revision }) => revision), [2]);
});

test('recovery keeps what it cannot verify and never removes saved files', (t) => {
  const f = custody(t);
  const folder = f.folder(jobA);
  assert.equal(ok(f.attach(jobA, 'saved', Buffer.from('synthetic saved bytes\n'), 'attach-saved')).revision, 2);
  // Leftovers an older version could leave: no intent names them.
  const legacyStage = join(folder, '.staging-00000000-0000-4000-8000-000000000000');
  const legacyRecord = join(folder, '.meta-00000000-0000-4000-8000-000000000001');
  writeFileSync(legacyStage, 'synthetic legacy stage');
  writeFileSync(legacyRecord, 'synthetic legacy record');
  // A torn pending intent that never became visible.
  const tornPending = join(f.directory, `.staging-pending+${'0'.repeat(32)}+00000000-0000-4000-8000-000000000002`);
  writeFileSync(tornPending, '{"schema":"attachment-stage/v1","uu');

  const changed = holdStage(t, join(folder, 'changed'));
  assertBusy(() => f.upload(jobA, 'changed', Buffer.from('synthetic changed bytes\n')), changed.publication);
  changed.release();
  appendFileSync(changed.stage(), 'tampered');
  const changedBytes = readFileSync(changed.stage());

  const linked = holdStage(t, join(folder, 'linked'));
  assertBusy(() => f.upload(jobA, 'linked', Buffer.from('synthetic linked bytes\n')), linked.publication);
  linked.release();
  const extraLink = join(f.directory, 'synthetic-extra-link');
  linkSync(linked.stage(), extraLink);

  const savedFiles = new Map(['saved', 'saved.json'].map((name) => [name, readFileSync(join(folder, name))]));
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 0, kept: 3, failed: 0 });
  assert.deepEqual(readFileSync(changed.stage()), changedBytes);
  assert.equal(existsSync(linked.stage()), true);
  for (const path of [legacyStage, legacyRecord, tornPending]) assert.equal(existsSync(path), true);
  for (const [name, bytes] of savedFiles) assert.deepEqual(readFileSync(join(folder, name)), bytes);

  // With the extra link gone, that stage is again verifiably the one its intent recorded.
  unlinkSync(extraLink);
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 1, kept: 2, failed: 0 });
  assert.equal(existsSync(linked.stage()), false);
  assert.equal(f.intents().length, 1);
});

test('an intent that cannot be renamed into place leaves nothing, or a whole pending intent that recovery can verify', (t) => {
  const f = custody(t);
  const plan = Buffer.from('synthetic plan bytes\n');
  let blockIntent = true;
  let removable = true;
  const pendingFailure = sharing('synthetic intent rename locked');
  intercept(t, 'renameSync', (rename) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (blockIntent && basename(String(from)).startsWith('.staging-pending+')) throw pendingFailure;
    rename(from, to);
  }) as typeof rename);
  intercept(t, 'rmSync', (remove) => ((target: fs.PathLike, options?: fs.RmOptions) => {
    if (!removable && stageName.test(basename(String(target)))) throw sharing('synthetic stage still open', 'EBUSY');
    remove(target, options);
  }) as typeof remove);

  // Every bounded attempt at the intent rename is refused: the retryable busy refusal, nothing published.
  assertBusy(() => f.attach(jobA, 'plan', plan, 'attach-plan'), pendingFailure);
  assert.deepEqual(readdirSync(f.folder(jobA)), []);
  assert.deepEqual(readdirSync(f.directory).filter((name) => name.startsWith('.staging-')), []);

  // With the stage's removal failing too, the answer is still the publication's own refusal.
  removable = false;
  assertBusy(() => f.attach(jobA, 'plan', plan, 'attach-plan'), pendingFailure);
  assert.equal(f.stages(jobA).length, 1);
  assert.equal(readdirSync(f.directory).filter((name) => name.startsWith('.staging-pending+')).length, 1);
  assert.equal(f.revision(jobA), 1);

  blockIntent = false;
  removable = true;
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 1, kept: 0, failed: 0 });
  assert.deepEqual(readdirSync(f.folder(jobA)), []);
  assert.deepEqual(readdirSync(f.directory).filter((name) => name.startsWith('.staging-')), []);
  assert.equal(ok(f.attach(jobA, 'plan', plan, 'attach-plan')).revision, 2);
  const replay = ok(f.attach(jobA, 'plan', plan, 'attach-plan'));
  assert.deepEqual([replay.revision, replay.replayed], [2, true]);
});

/** Count renames of pending intents into place, letting `attempt` decide each one. */
function intentRenames(t: TestContext, attempt: (count: number) => void) {
  let calls = 0;
  let active = true;
  intercept(t, 'renameSync', (rename) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (active && basename(String(from)).startsWith('.staging-pending+')) {
      calls += 1;
      attempt(calls);
    }
    rename(from, to);
  }) as typeof rename);
  return { calls: () => calls, release: () => { active = false; } };
}

test('app upload: an intent rename held through every attempt answers 423, keeps prior bytes and revision, then saves once', (t) => {
  const f = custody(t);
  const saved = Buffer.from('synthetic saved bytes\n');
  assert.equal(ok(f.attach(jobA, 'saved', saved, 'attach-saved')).revision, 2);
  const savedFiles = new Map(f.files(jobA).map((name) => [name, readFileSync(join(f.folder(jobA), name))]));
  const jobsBefore = f.jobs();
  const plan = Buffer.from('synthetic plan bytes\n');
  const held = sharing('synthetic intent rename locked', 'EBUSY');
  const renames = intentRenames(t, () => { throw held; });

  assertBusy(() => f.upload(jobA, 'plan', plan), held);
  assert.equal(renames.calls(), 5, 'the shared bounded schedule');
  assert.equal(f.store.readDocument(jobA, 'plan'), null, 'no new attachment is exposed');
  assert.deepEqual(f.intents(), [], 'no receipt is recorded');
  assert.deepEqual(f.jobs(), jobsBefore);
  for (const [name, bytes] of savedFiles) assert.deepEqual(readFileSync(join(f.folder(jobA), name)), bytes);
  assert.deepEqual(f.files(jobA), [...savedFiles.keys()]);

  renames.release();
  const stored = f.upload(jobA, 'plan', plan);
  assert.equal(stored.sha256, digest(plan));
  assert.deepEqual(f.upload(jobA, 'plan', plan), stored);
  assert.deepEqual(f.jobs(), jobsBefore, 'the app upload records no job revision');
  assert.deepEqual(f.intents(), []);
});

for (const route of ['app upload', 'document.attach'] as const) {
  test(`${route}: a briefly held intent rename is waited out and saves once`, (t) => {
    const f = custody(t);
    const plan = Buffer.from('synthetic plan bytes\n');
    const renames = intentRenames(t, (count) => {
      if (count <= 2) throw sharing('synthetic intent rename locked', 'EPERM');
    });
    if (route === 'app upload') {
      assert.equal(f.upload(jobA, 'plan', plan).sha256, digest(plan));
    } else {
      assert.equal(ok(f.attach(jobA, 'plan', plan, 'attach-plan')).revision, 2);
    }
    assert.equal(renames.calls(), 3);
    assert.deepEqual(f.files(jobA), ['plan', 'plan.json']);
  });

  test(`${route}: another intent rename error gets one attempt and keeps its own error`, (t) => {
    const f = custody(t);
    const jobsBefore = f.jobs();
    const failure = sharing('synthetic intent rename failure', 'EIO');
    const renames = intentRenames(t, () => { throw failure; });
    const send = () => (route === 'app upload'
      ? f.upload(jobA, 'plan', Buffer.from('synthetic plan bytes\n'))
      : f.attach(jobA, 'plan', Buffer.from('synthetic plan bytes\n'), 'attach-plan'));
    assert.throws(send, (error) => error === failure);
    assert.equal(renames.calls(), 1);
    assert.deepEqual(f.jobs(), jobsBefore);
    assert.deepEqual(readdirSync(f.folder(jobA)), []);
    assert.deepEqual(readdirSync(f.directory).filter((name) => name.startsWith('.staging-')), []);
  });
}

test('a held write of the pending intent keeps its own error, not the busy refusal', (t) => {
  const f = custody(t);
  const jobsBefore = f.jobs();
  const held = sharing('synthetic pending intent write refused', 'EPERM');
  intercept(t, 'openSync', ((open: typeof fs.openSync) => ((path: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
    if (basename(String(path)).startsWith('.staging-pending+')) throw held;
    return open(path, flags ?? 'r', mode);
  }) as typeof open) as never);
  assert.throws(() => f.attach(jobA, 'plan', Buffer.from('synthetic plan bytes\n'), 'attach-plan'), (error) => error === held);
  assert.deepEqual(f.jobs(), jobsBefore);
  assert.deepEqual(readdirSync(f.folder(jobA)), []);
});

test('a jobs.json save Windows still holds after attachment publication is the job-save refusal, not the attachment one', (t) => {
  const f = custody(t);
  const jobsBefore = f.jobs();
  const held = sharing('synthetic jobs save locked', 'EPERM');
  intercept(t, 'renameSync', (rename) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (basename(String(to)) === 'jobs.json') throw held;
    rename(from, to);
  }) as typeof rename);
  const answer = f.attach(jobA, 'plan', Buffer.from('synthetic plan bytes\n'), 'attach-plan');
  refused(answer, 'job_save_busy');
  assert.equal(httpStatus(answer), 423);
  assert.deepEqual(f.jobs(), jobsBefore);
  assert.equal(f.revision(jobA), 1);
});

function link(target: string, path: string) {
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
}

/** A link at a document's own name. Windows junctions need no extra privilege, so they stand in for leaf links there. */
function leafLink(target: string, path: string) {
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'file');
}

test('reads refuse a linked folder or a linked record or byte name, and writes never replace one', (t) => {
  const f = custody(t);
  const folder = f.folder(jobA);
  const plan = Buffer.from('synthetic plan bytes\n');
  assert.equal(ok(f.attach(jobA, 'plan', plan, 'attach-plan')).revision, 2);
  const outside = mkdtempSync(join(tmpdir(), 'projects-attachment-leaf-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const outsideFile = join(outside, 'target');
  writeFileSync(outsideFile, 'synthetic outside bytes');
  const leafTarget = process.platform === 'win32' ? outside : outsideFile;
  const outsideBefore = new Map(readdirSync(outside).map((name) => [name, readFileSync(join(outside, name))]));
  const outsideAfter = () => new Map(readdirSync(outside).map((name) => [name, readFileSync(join(outside, name))]));

  // The job's folder moved elsewhere and linked back: the read path refuses it before reading inside.
  const moved = join(outside, 'moved');
  renameSync(folder, moved);
  link(moved, folder);
  assert.equal(f.store.readDocument(jobA, 'plan'), null);
  refused(f.call('document.read', { jobId: jobA, documentId: 'plan' }), 'unknown_document');
  unlinkSync(folder);
  renameSync(moved, folder);
  assert.deepEqual(f.store.readDocument(jobA, 'plan')!.bytes, plan);

  // A link at the record name or at the byte name of a saved document: reads refuse it.
  const record = join(folder, 'plan.json');
  const recordBytes = readFileSync(record);
  renameSync(record, join(outside, 'plan.json'));
  leafLink(process.platform === 'win32' ? outside : join(outside, 'plan.json'), record);
  assert.equal(f.store.readDocument(jobA, 'plan'), null);
  refused(f.call('document.read', { jobId: jobA, documentId: 'plan' }), 'unknown_document');
  assert.throws(() => f.upload(jobA, 'plan', plan), (error) => error instanceof OperationFailure && error.code === 'document_id_exists');
  unlinkSync(record);
  writeFileSync(record, recordBytes);
  rmSync(join(outside, 'plan.json'));

  // A dangling or live link at a new document's byte or record name is refused, and never replaced by a rename.
  for (const name of ['fresh', 'fresh.json']) {
    leafLink(leafTarget, join(folder, name));
    assert.throws(() => f.upload(jobA, 'fresh', Buffer.from('synthetic fresh bytes\n')), (error) => error instanceof OperationFailure && error.code === 'document_id_exists');
    refused(f.attach(jobA, 'fresh', Buffer.from('synthetic fresh bytes\n'), 'attach-fresh', 2), 'document_id_exists');
    assert.equal(lstatSync(join(folder, name)).isSymbolicLink(), true);
    unlinkSync(join(folder, name));
  }
  if (process.platform !== 'win32') {
    leafLink(join(outside, 'missing'), join(folder, 'dangling'));
    assert.throws(() => f.upload(jobA, 'dangling', Buffer.from('synthetic dangling bytes\n')), (error) => error instanceof OperationFailure && error.code === 'document_id_exists');
    assert.equal(existsSync(join(outside, 'missing')), false);
    unlinkSync(join(folder, 'dangling'));
  }
  assert.deepEqual(outsideAfter(), outsideBefore);
  assert.deepEqual(f.files(jobA), ['plan', 'plan.json']);
  assert.equal(f.revision(jobA), 2);
  assert.equal(ok(f.attach(jobA, 'fresh', Buffer.from('synthetic fresh bytes\n'), 'attach-fresh', 2)).revision, 3);
});

test('a linked attachment folder is refused before anything inside it is read, written or removed', (t) => {
  const f = custody(t);
  const outside = mkdtempSync(join(tmpdir(), 'projects-attachment-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const bytes = Buffer.from('synthetic linked bytes\n');

  // The job's folder, then the documents folder, as a link elsewhere.
  mkdirSync(join(f.directory, 'documents'));
  link(outside, f.folder(jobA));
  refused(f.attach(jobA, 'plan', bytes, 'attach-plan'), 'document_id_exists');
  assert.throws(() => f.upload(jobA, 'plan', bytes), (error) => error instanceof OperationFailure && error.code === 'document_id_exists');
  assert.deepEqual(readdirSync(outside), []);
  unlinkSync(f.folder(jobA));
  rmSync(join(f.directory, 'documents'), { recursive: true });
  link(outside, join(f.directory, 'documents'));
  refused(f.attach(jobB, 'plan', bytes, 'attach-plan'), 'document_id_exists');
  assert.deepEqual(readdirSync(outside), []);
  unlinkSync(join(f.directory, 'documents'));
  assert.equal(f.revision(jobA), 1);

  // A held stage whose folder is later moved and linked back is not read or removed through the link.
  const held = holdStage(t, join(f.folder(jobA), 'plan'));
  assertBusy(() => f.upload(jobA, 'plan', bytes), held.publication);
  held.release();
  const moved = join(outside, 'moved');
  renameSync(f.folder(jobA), moved);
  // While the folder is simply gone, the intent stays: its stage still exists where the folder went.
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 0, kept: 1, failed: 0 });
  assert.equal(f.intents().length, 1);
  link(moved, f.folder(jobA));
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 0, kept: 0, failed: 1 });
  assert.equal(existsSync(join(moved, basename(held.stage()))), true);
  unlinkSync(f.folder(jobA));
  renameSync(moved, f.folder(jobA));
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 1, kept: 0, failed: 0 });
  assert.deepEqual(f.files(jobA), []);
});

test('a completed case variant at the record path keeps its role where file names ignore case', (t) => {
  const f = custody(t);
  const folder = f.folder(jobA);
  const plan = Buffer.from('synthetic plan bytes\n');
  const planRecord: JobDocument = { id: 'plan', name: 'plan.txt', mediaType: 'text/plain', byteLength: plan.length, sha256: digest(plan) };
  const competing = Buffer.from(`${JSON.stringify(planRecord)}\n`);
  const blocked = failRecord(t, join(folder, 'plan.json'));
  assertBusy(() => f.attach(jobA, 'plan', plan, 'attach-plan'), blocked.failure);
  blocked.release();
  // `Plan.json` saves whole and retires its intent. Where case is ignored, its bytes are the file at `plan.json`.
  assert.equal(ok(f.attach(jobA, 'Plan.json', competing, 'attach-upper-json', 1, 'plan-record.txt')).revision, 2);
  assert.equal(f.store.readDocument(jobA, 'Plan.json')!.document.name, 'plan-record.txt');

  if (caseless) {
    assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 0, kept: 1, failed: 0 });
    const files = f.files(jobA);
    refused(f.attach(jobA, 'plan', plan, 'attach-plan', 2), 'document_id_exists');
    assert.throws(() => f.upload(jobA, 'plan', plan), (error) => error instanceof OperationFailure && error.code === 'document_id_exists');
    assertNotStored(f, jobA, planRecord);
    assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 0, kept: 1, failed: 0 });
    assert.deepEqual(f.files(jobA), files);
    assert.deepEqual(readFileSync(join(folder, 'plan')), plan);
    assert.equal(f.upload(jobA, 'Plan.json', competing, 'plan-record.txt').name, 'plan-record.txt');
  } else {
    // Separate files here: `plan` finishes its own record with its same request.
    assert.equal(ok(f.attach(jobA, 'plan', plan, 'attach-plan', 2)).revision, 3);
    assert.deepEqual(f.store.readDocument(jobA, 'plan')!.document, planRecord);
  }
});

test('an exact repeat of a saved original succeeds when a nested .json.json document describes its record', (t) => {
  const f = custody(t);
  const folder = f.folder(jobA);
  const plan = Buffer.from('synthetic plan bytes\n');
  assert.equal(ok(f.attach(jobA, 'plan', plan, 'attach-plan')).revision, 2);
  const saved = f.store.readDocument(jobA, 'plan')!.document;
  const record = readFileSync(join(folder, 'plan.json'));
  // A separate document whose bytes describe `plan.json` as if it were a document.
  const nested = Buffer.from(`${JSON.stringify({ id: 'plan.json', name: 'plan-record.txt', mediaType: 'application/json', byteLength: record.length, sha256: digest(record) })}\n`);
  assert.equal(ok(f.attach(jobA, 'plan.json.json', nested, 'attach-nested', 2, 'nested.json')).revision, 3);
  assert.deepEqual(f.intents(), []);
  const jobsBefore = f.jobs();
  const files = f.files(jobA);

  assert.deepEqual(f.upload(jobA, 'plan', plan), saved);
  const replay = ok(f.attach(jobA, 'plan', plan, 'attach-plan'));
  assert.deepEqual([replay.revision, replay.replayed], [2, true]);
  assert.deepEqual(f.store.readDocument(jobA, 'plan')!.document, saved);
  assert.equal(f.store.readDocument(jobA, 'plan.json.json')!.document.name, 'nested.json');
  // `plan.json` is `plan`'s record, not a document of its own.
  assert.equal(f.store.readDocument(jobA, 'plan.json'), null);
  assert.equal(Buffer.from(ok(f.call('document.read', { jobId: jobA, documentId: 'plan' })).bytesBase64 as string, 'base64').equals(plan), true);
  assert.deepEqual(f.files(jobA), files);
  assert.deepEqual(f.jobs(), jobsBefore);
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 0, kept: 0, failed: 0 });
});

test('document IDs that differ only by case share a slot where file names ignore case', (t) => {
  const f = custody(t);
  const folder = f.folder(jobA);
  const bytes = Buffer.from('synthetic plan bytes\n');
  const blocked = failRecord(t, join(folder, 'Plan.json'));
  assertBusy(() => f.attach(jobA, 'Plan', bytes, 'attach-upper'), blocked.failure);
  blocked.release();

  if (caseless) {
    // `plan` is the same file as `Plan` here, and an intent shows those bytes are `Plan`'s.
    assert.throws(() => f.upload(jobA, 'plan', bytes), (error) => error instanceof OperationFailure && error.code === 'document_id_exists');
    assert.equal(existsSync(join(folder, 'Plan.json')), false);
  } else {
    assert.equal(f.upload(jobA, 'plan', bytes).id, 'plan');
  }
  assert.equal(ok(f.attach(jobA, 'Plan', bytes, 'attach-upper')).revision, 2);
  assert.equal(f.store.readDocument(jobA, 'Plan')!.document.id, 'Plan');
});

test('the published bytes keep the file identity their intent recorded for the stage', (t) => {
  const f = custody(t);
  const bytes = Buffer.from('synthetic identity bytes\n');
  const staged = f.store.stageDocument(jobA, 'plan', bytes, digest(bytes));
  const [name] = f.intents();
  assert.ok(name);
  const intent = JSON.parse(readFileSync(join(f.directory, name), 'utf8')) as { dev: string; ino: string };
  const stage = lstatSync(join(f.folder(jobA), f.stages(jobA)[0]!), { bigint: true });
  assert.deepEqual([String(stage.dev), String(stage.ino)], [intent.dev, intent.ino]);
  try {
    f.store.commitDocument(jobA, { id: 'plan', name: 'plan.txt', mediaType: 'text/plain', byteLength: 0, sha256: '' }, staged);
  } finally {
    staged.discard();
  }
  const published = lstatSync(join(f.folder(jobA), 'plan'), { bigint: true });
  assert.deepEqual([String(published.dev), String(published.ino)], [intent.dev, intent.ino]);
  assert.deepEqual(f.intents(), []);
});

test('a backup and its restore keep saved attachments and leave staging custody out', (t) => {
  const f = custody(t);
  const plan = Buffer.from('synthetic saved plan\n');
  assert.equal(ok(f.attach(jobA, 'plan', plan, 'attach-plan')).revision, 2);
  const held = holdStage(t, join(f.folder(jobA), 'other'));
  assertBusy(() => f.upload(jobA, 'other', Buffer.from('synthetic held bytes\n')), held.publication);
  held.release();
  const [intent] = f.intents();
  assert.ok(intent);

  const manifest = backupManifest(f.directory, at);
  const paths = manifest.entries.map((entry) => entry.path);
  assert.ok(paths.includes(`documents/${jobA}/plan`) && paths.includes(`documents/${jobA}/plan.json`) && paths.includes('jobs.json'));
  assert.ok(paths.every((path) => !basename(path).startsWith('.staging-')));
  assert.deepEqual(manifest.leftOut.sort(), [intent, `documents/${jobA}/${basename(held.stage())}`].sort());

  // Restore the listed entries into an empty folder, as a hand restore of the archive would.
  const restored = mkdtempSync(join(tmpdir(), 'projects-attachment-restored-'));
  t.after(() => rmSync(restored, { recursive: true, force: true }));
  for (const entry of manifest.entries) {
    const target = join(restored, ...entry.path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(f.directory, ...entry.path.split('/')), target);
    assert.equal(digest(readFileSync(target)), entry.sha256);
  }
  const store = createJobStore(restored);
  const read = runOperation(store, 'document.read', { jobId: jobA, documentId: 'plan' }, agent);
  assert.equal(Buffer.from(ok(read).bytesBase64 as string, 'base64').equals(plan), true);
  assert.deepEqual(recoverAttachmentStages(restored), { retired: 0, kept: 0, failed: 0 });
  const replay = ok(runOperation(store, 'document.attach', {
    jobId: jobA, baseRevision: 1, requestId: 'attach-plan', documentId: 'plan', name: 'plan.txt', mediaType: 'text/plain', bytesBase64: plan.toString('base64'),
  }, agent, () => at));
  assert.deepEqual([replay.revision, replay.replayed], [2, true]);
});

test('saved attachments keep the format an older version reads, and an older install keeps working', (t) => {
  const f = custody(t);
  const plan = Buffer.from('synthetic plan bytes\n');
  ok(f.attach(jobA, 'plan', plan, 'attach-plan'));
  const record = { id: 'plan', name: 'plan.txt', mediaType: 'text/plain', byteLength: plan.length, sha256: digest(plan) };
  assert.equal(readFileSync(join(f.folder(jobA), 'plan.json'), 'utf8'), `${JSON.stringify(record)}\n`);
  assert.deepEqual(f.files(jobA), ['plan', 'plan.json']);
  assert.deepEqual(readdirSync(f.directory).filter((name) => name.startsWith('.')), []);

  // An install saved by an older version: bytes, record and job revision, plus an older leftover stage, and no intents.
  const legacy = Buffer.from('synthetic legacy plan\n');
  const legacyRecord: JobDocument = { id: 'legacy', name: 'legacy.txt', mediaType: 'text/plain', byteLength: legacy.length, sha256: digest(legacy) };
  mkdirSync(f.folder(jobB), { recursive: true });
  writeFileSync(join(f.folder(jobB), 'legacy'), legacy);
  writeFileSync(join(f.folder(jobB), 'legacy.json'), `${JSON.stringify(legacyRecord)}\n`);
  writeFileSync(join(f.folder(jobB), '.staging-00000000-0000-4000-8000-000000000003'), 'synthetic older leftover');
  const snapshot = f.store.readJob(jobB)!.snapshot;
  assert.equal(f.store.submit(jobB, { opId: 'legacy-save', baseRevision: 1, snapshot: { ...snapshot, documents: [legacyRecord] } }).status, 'accepted');
  const before = f.files(jobB);

  const read = ok(f.call('document.read', { jobId: jobB, documentId: 'legacy' }));
  assert.equal(Buffer.from(read.bytesBase64 as string, 'base64').equals(legacy), true);
  assert.deepEqual(f.upload(jobB, 'legacy', legacy, 'legacy.txt'), legacyRecord);
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 0, kept: 0, failed: 0 });
  assert.deepEqual(f.files(jobB), before);
  assert.deepEqual(f.intents(), []);
});

// ---------------------------------------------------------------------------------------------------------------
// Bounded publication attempts and the retryable busy refusal.

/** Count renames onto `destination`, letting `attempt` decide each one. */
function renamesOnto(t: TestContext, destination: string, attempt: (from: string, rename: typeof fs.renameSync, count: number) => void) {
  let calls = 0;
  const release = intercept(t, 'renameSync', (rename) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) !== destination) return rename(from, to);
    calls += 1;
    attempt(String(from), rename, calls);
  }) as typeof rename);
  return { calls: () => calls, release };
}

for (const route of ['app upload', 'document.attach'] as const) {
  for (const target of ['bytes', 'record'] as const) {
    test(`${route}: a ${target} destination that appears during a wait is kept and refused, with no second rename`, (t) => {
      const f = custody(t);
      const bytes = Buffer.from('synthetic plan bytes\n');
      const destination = join(f.folder(jobA), target === 'bytes' ? 'plan' : 'plan.json');
      const competing = Buffer.from('synthetic competing owner\n');
      const jobsBefore = f.jobs();
      const renames = renamesOnto(t, destination, () => {
        // Windows refuses the first rename; meanwhile another owner puts a file at the destination.
        writeFileSync(destination, competing);
        throw sharing('synthetic sharing violation on rename', 'EBUSY');
      });
      const send = () => (route === 'app upload' ? f.upload(jobA, 'plan', bytes) : f.attach(jobA, 'plan', bytes, 'attach-plan'));
      if (route === 'app upload') {
        assert.throws(send, (error) => error instanceof OperationFailure && error.code === 'document_id_exists');
      } else {
        const answer = send() as OperationAnswer;
        refused(answer, 'document_id_exists');
        assert.equal(httpStatus(answer), 409);
      }
      assert.equal(renames.calls(), 1, 'the competing file is never renamed over');
      assert.deepEqual(readFileSync(destination), competing);
      assert.deepEqual(f.jobs(), jobsBefore);
      assert.equal(f.revision(jobA), 1);
    });
  }

  test(`${route}: another rename error gets one attempt and keeps its own error`, (t) => {
    const f = custody(t);
    const bytes = Buffer.from('synthetic plan bytes\n');
    const destination = join(f.folder(jobA), 'plan');
    const failure = sharing('synthetic disk failure on rename', 'EIO');
    const jobsBefore = f.jobs();
    const renames = renamesOnto(t, destination, () => { throw failure; });
    const send = () => (route === 'app upload' ? f.upload(jobA, 'plan', bytes) : f.attach(jobA, 'plan', bytes, 'attach-plan'));
    assert.throws(send, (error) => error === failure);
    assert.equal(renames.calls(), 1);
    assert.equal(existsSync(destination), false);
    assert.deepEqual(f.jobs(), jobsBefore);
    assert.deepEqual(f.stages(jobA), []);
  });

  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    test(`${route}: a transient ${code} is waited out, saves once and replays without another rename`, (t) => {
      const f = custody(t);
      const bytes = Buffer.from('synthetic plan bytes\n');
      const destination = join(f.folder(jobA), 'plan');
      const renames = renamesOnto(t, destination, (from, rename, count) => {
        if (count <= 2) throw sharing(`synthetic ${code} on rename`, code);
        rename(from, destination);
      });
      if (route === 'app upload') {
        const saved = f.upload(jobA, 'plan', bytes);
        assert.deepEqual(f.upload(jobA, 'plan', bytes), saved);
      } else {
        assert.equal(ok(f.attach(jobA, 'plan', bytes, 'attach-plan')).revision, 2);
        const replay = ok(f.attach(jobA, 'plan', bytes, 'attach-plan'));
        assert.deepEqual([replay.revision, replay.replayed], [2, true]);
      }
      assert.equal(renames.calls(), 3);
      assert.deepEqual(readFileSync(destination), bytes);
      assert.deepEqual(f.files(jobA), ['plan', 'plan.json']);
    });
  }
}

/**
 * Hold a real NTFS handle with no sharing on `path`, from another process, until `release` is called. Returns once the
 * handle is open, so the caller's next rename meets it.
 */
function holdNatively(path: string, signals: string) {
  mkdirSync(signals, { recursive: true });
  const locked = join(signals, 'locked');
  const release = join(signals, 'release');
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const script = [
    '$h = $null',
    `for ($i = 0; $i -lt 200 -and $null -eq $h; $i++) { try { $h = [System.IO.File]::Open(${quote(path)}, 'Open', 'ReadWrite', 'None') } catch { Start-Sleep -Milliseconds 10 } }`,
    'if ($null -eq $h) { exit 3 }',
    `New-Item -ItemType File -Path ${quote(locked)} | Out-Null`,
    `while (-not (Test-Path ${quote(release)})) { Start-Sleep -Milliseconds 10 }`,
    '$h.Dispose()',
  ].join('; ');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', windowsHide: true });
  const exited = once(child, 'exit');
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 15000;
  while (!existsSync(locked)) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error('the native lock helper did not take the handle');
    Atomics.wait(sleeper, 0, 0, 10);
  }
  return { exited, release: () => writeFileSync(release, '') };
}

test('native Windows: a real sharing lock that outlasts every attempt answers 423 with saved bytes and revision kept, and the same request saves once after release', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = custody(t);
  const signals = mkdtempSync(join(tmpdir(), 'projects-attachment-lock-'));
  t.after(() => rmSync(signals, { recursive: true, force: true }));
  // A saved document whose bytes and record must not change.
  const saved = Buffer.from('synthetic saved bytes\n');
  assert.equal(ok(f.attach(jobA, 'saved', saved, 'attach-saved')).revision, 2);
  const savedFiles = new Map(['saved', 'saved.json'].map((name) => [name, readFileSync(join(f.folder(jobA), name))]));
  const jobsBefore = f.jobs();
  const bytes = Buffer.from('synthetic plan bytes\n');
  const destination = join(f.folder(jobA), 'plan');
  const codes: string[] = [];
  let helper: ReturnType<typeof holdNatively> | undefined;
  renamesOnto(t, destination, (from, rename) => {
    helper ??= holdNatively(from, signals);
    try {
      rename(from, destination);
    } catch (error) {
      codes.push((error as NodeJS.ErrnoException).code ?? 'unknown');
      throw error;
    }
  });
  const busy = f.attach(jobA, 'plan', bytes, 'attach-plan', 2);
  refused(busy, 'attachment_publication_busy');
  assert.equal(httpStatus(busy), 423);
  // The first rename meets the handle; later attempts may meet it already at the verification read. Either way the
  // attempts are bounded and every refusal is a sharing violation.
  assert.ok(codes.length >= 1 && codes.length <= 5, JSON.stringify(codes));
  assert.ok(codes.every((code) => ['EPERM', 'EBUSY', 'EACCES'].includes(code)), JSON.stringify(codes));
  assert.deepEqual(f.jobs(), jobsBefore);
  assert.equal(existsSync(destination), false);
  for (const [name, content] of savedFiles) assert.deepEqual(readFileSync(join(f.folder(jobA), name)), content);
  // Windows still holds the stage, so it stays under its intent.
  assert.equal(f.stages(jobA).length, 1);
  assert.equal(f.intents().length, 1);

  helper!.release();
  await helper!.exited;
  assert.equal(ok(f.attach(jobA, 'plan', bytes, 'attach-plan', 2)).revision, 3);
  const replay = ok(f.attach(jobA, 'plan', bytes, 'attach-plan', 2));
  assert.deepEqual([replay.revision, replay.replayed], [3, true]);
  assert.deepEqual(readFileSync(destination), bytes);
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 1, kept: 0, failed: 0 });
  t.diagnostic(`native rename codes: ${codes.join(',')}`);
});

// ---------------------------------------------------------------------------------------------------------------
// Content verification at publication: changed bytes are never published, and a held read is waited out.

const stagePattern = /\.staging-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test('bytes changed at the same length after staging are never published, as on main', (t) => {
  const f = custody(t);
  const bytes = Buffer.from('synthetic plan bytes\n');
  const staged = f.store.stageDocument(jobA, 'plan', bytes, digest(bytes));
  const [stageName] = f.stages(jobA);
  assert.ok(stageName);
  const stage = join(f.folder(jobA), stageName);
  const before = lstatSync(stage, { bigint: true });
  writeFileSync(stage, Buffer.from('synthetic PLAN bytes\n'));
  const after = lstatSync(stage, { bigint: true });
  assert.deepEqual([after.ino, after.size], [before.ino, before.size], 'the same file at the same length');
  try {
    assert.throws(() => f.store.commitDocument(jobA, { id: 'plan', name: 'plan.txt', mediaType: 'text/plain', byteLength: 0, sha256: '' }, staged),
      /document_write_unverified/);
  } finally {
    staged.discard();
  }
  assert.equal(existsSync(join(f.folder(jobA), 'plan')), false);
  assert.equal(f.store.readDocument(jobA, 'plan'), null);
  // The changed stage no longer matches its intent: it is kept, not removed, and not published.
  assert.equal(existsSync(stage), true);
  assert.deepEqual(recoverAttachmentStages(f.directory), { retired: 0, kept: 1, failed: 0 });
});

for (const route of ['app upload', 'document.attach'] as const) {
  test(`${route}: bytes changed at the same length between attempts are refused, never cataloged`, (t) => {
    const f = custody(t);
    const bytes = Buffer.from('synthetic plan bytes\n');
    const destination = join(f.folder(jobA), 'plan');
    const jobsBefore = f.jobs();
    const renames = renamesOnto(t, destination, (from) => {
      // While Windows refuses the rename, something rewrites the stage in place at the same length.
      writeFileSync(from, Buffer.from('synthetic PLAN bytes\n'));
      throw sharing('synthetic sharing violation on rename', 'EBUSY');
    });
    if (route === 'app upload') {
      assert.throws(() => f.upload(jobA, 'plan', bytes), (error) => error instanceof OperationFailure && error.code === 'document_write_unverified');
    } else {
      const answer = f.attach(jobA, 'plan', bytes, 'attach-plan');
      refused(answer, 'document_write_unverified');
      assert.equal(httpStatus(answer), 503);
    }
    assert.equal(renames.calls(), 1, 'the changed stage is not renamed again');
    assert.equal(existsSync(destination), false);
    assert.equal(f.store.readDocument(jobA, 'plan'), null);
    assert.deepEqual(f.jobs(), jobsBefore);
    assert.equal(f.stages(jobA).length, 1, 'the changed stage is kept under its intent');
    assert.equal(f.intents().length, 1);
    // No replay receipt was recorded: the same request later saves once, from its own new stage.
    renames.release();
    if (route === 'document.attach') {
      assert.equal(ok(f.attach(jobA, 'plan', bytes, 'attach-plan')).revision, 2);
      assert.deepEqual(ok(f.attach(jobA, 'plan', bytes, 'attach-plan')).replayed, true);
    } else {
      assert.equal(f.upload(jobA, 'plan', bytes).sha256, digest(bytes));
    }
    assert.deepEqual(readFileSync(destination), bytes);
  });
}

test('a record temp changed at the same length between attempts is never published', (t) => {
  const f = custody(t);
  const bytes = Buffer.from('synthetic plan bytes\n');
  const record = join(f.folder(jobA), 'plan.json');
  const jobsBefore = f.jobs();
  const renames = renamesOnto(t, record, (from) => {
    const text = readFileSync(from, 'utf8');
    writeFileSync(from, text.replace('plan.txt', 'PLAN.txt'));
    throw sharing('synthetic sharing violation on rename', 'EBUSY');
  });
  refused(f.attach(jobA, 'plan', bytes, 'attach-plan'), 'document_write_unverified');
  assert.equal(renames.calls(), 1);
  assert.equal(existsSync(record), false);
  assert.equal(f.store.readDocument(jobA, 'plan'), null);
  refused(f.call('document.read', { jobId: jobA, documentId: 'plan' }), 'unknown_document');
  assert.deepEqual(f.jobs(), jobsBefore);
  // The published bytes keep their intent, so the same request finishes its own record once released.
  renames.release();
  assert.equal(ok(f.attach(jobA, 'plan', bytes, 'attach-plan')).revision, 2);
  assert.equal(f.store.readDocument(jobA, 'plan')!.document.name, 'plan.txt');
});

for (const outcome of ['released', 'held'] as const) {
  test(`a verification read Windows refuses is waited out like the rename (${outcome})`, (t) => {
    const f = custody(t);
    const bytes = Buffer.from('synthetic plan bytes\n');
    const destination = join(f.folder(jobA), 'plan');
    const jobsBefore = f.jobs();
    const held = sharing('synthetic stage read refused', 'EBUSY');
    let reads = 0;
    let refusals = 0;
    intercept(t, 'readFileSync', (read) => ((path: fs.PathOrFileDescriptor, options?: unknown) => {
      if (typeof path === 'string' && stagePattern.test(path)) {
        reads += 1;
        // The read-back while staging is allowed; the reads at publication are refused while the stage is held.
        if (reads > 1 && (outcome === 'held' || refusals < 2)) {
          refusals += 1;
          throw held;
        }
      }
      return read(path, options as never);
    }) as typeof read);
    const renames = renamesOnto(t, destination, (from, rename) => rename(from, destination));
    const answer = f.attach(jobA, 'plan', bytes, 'attach-plan');
    if (outcome === 'held') {
      refused(answer, 'attachment_publication_busy');
      assert.equal(httpStatus(answer), 423);
      // Five bounded publication attempts, then the cleanup's own ownership read, also refused, so the stage stays.
      assert.equal(refusals, 6);
      assert.equal(renames.calls(), 0, 'an unverified stage is never renamed');
      assert.equal(f.stages(jobA).length, 1);
      assert.equal(f.intents().length, 1);
      assert.equal(existsSync(destination), false);
      assert.deepEqual(f.jobs(), jobsBefore);
    } else {
      assert.equal(ok(answer).revision, 2);
      assert.equal(refusals, 2);
      assert.equal(renames.calls(), 1);
      assert.deepEqual(readFileSync(destination), bytes);
    }
  });
}

test('native Windows: a real sharing lock on the pending intent through every attempt answers 423, then the same request saves once', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = custody(t);
  const signals = mkdtempSync(join(tmpdir(), 'projects-intent-lock-'));
  t.after(() => rmSync(signals, { recursive: true, force: true }));
  const saved = Buffer.from('synthetic saved bytes\n');
  assert.equal(ok(f.attach(jobA, 'saved', saved, 'attach-saved')).revision, 2);
  const savedFiles = new Map(f.files(jobA).map((name) => [name, readFileSync(join(f.folder(jobA), name))]));
  const jobsBefore = f.jobs();
  const plan = Buffer.from('synthetic plan bytes\n');
  const codes: string[] = [];
  let helper: ReturnType<typeof holdNatively> | undefined;
  let active = true;
  intercept(t, 'renameSync', (rename) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (active && basename(String(from)).startsWith('.staging-pending+')) {
      helper ??= holdNatively(String(from), signals);
      try {
        rename(from, to);
      } catch (error) {
        codes.push((error as NodeJS.ErrnoException).code ?? 'unknown');
        throw error;
      }
      return;
    }
    rename(from, to);
  }) as typeof rename);

  const busy = f.attach(jobA, 'plan', plan, 'attach-plan', 2);
  refused(busy, 'attachment_publication_busy');
  assert.equal(httpStatus(busy), 423);
  assert.equal(codes.length, 5, JSON.stringify(codes));
  assert.ok(codes.every((code) => ['EPERM', 'EBUSY', 'EACCES'].includes(code)), JSON.stringify(codes));
  assert.deepEqual(f.jobs(), jobsBefore);
  assert.equal(f.store.readDocument(jobA, 'plan'), null);
  for (const [name, bytes] of savedFiles) assert.deepEqual(readFileSync(join(f.folder(jobA), name)), bytes);

  helper!.release();
  await helper!.exited;
  active = false;
  // The held pending intent named a verified stage: recovery removes both once Windows lets go.
  recoverAttachmentStages(f.directory);
  assert.equal(ok(f.attach(jobA, 'plan', plan, 'attach-plan', 2)).revision, 3);
  const replay = ok(f.attach(jobA, 'plan', plan, 'attach-plan', 2));
  assert.deepEqual([replay.revision, replay.replayed], [3, true]);
  assert.deepEqual(readFileSync(join(f.folder(jobA), 'plan')), plan);
  assert.deepEqual(readdirSync(f.directory).filter((name) => name.startsWith('.staging-')), []);
  t.diagnostic(`native intent rename codes: ${codes.join(',')}`);
});

// ---------------------------------------------------------------------------------------------------------------
// The job commit: jobs.json held by Windows after the store's bounded retry.

/** Count renames onto jobs.json, letting `attempt` decide each one. */
function jobSaves(t: TestContext, directory: string, attempt: (from: string, rename: typeof fs.renameSync, count: number) => void) {
  const destination = join(directory, 'jobs.json');
  let calls = 0;
  let active = true;
  intercept(t, 'renameSync', (rename) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (!active || String(to) !== destination) return rename(from, to);
    calls += 1;
    attempt(String(from), rename, calls);
  }) as typeof rename);
  return { calls: () => calls, release: () => { active = false; } };
}

async function catalogRoute(t: TestContext, f: ReturnType<typeof custody>) {
  const server = createServer((request, response) => {
    handleApi(f.store, request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'local_api_failed' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as { port: number };
  return async (input: Record<string, unknown>) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/operations/document.attach`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ actor: agent, input }),
    });
    return { status: response.status, answer: await response.json() as OperationAnswer };
  };
}

test('document.attach through the catalog route: a held job save answers 423 job_save_busy, then the same request saves once and replays', async (t) => {
  const f = custody(t);
  const saved = Buffer.from('synthetic saved bytes\n');
  assert.equal(ok(f.attach(jobA, 'saved', saved, 'attach-saved')).revision, 2);
  const savedFiles = new Map(f.files(jobA).map((name) => [name, readFileSync(join(f.folder(jobA), name))]));
  const jobsBefore = f.jobs();
  const plan = Buffer.from('synthetic plan bytes\n');
  const input = { jobId: jobA, baseRevision: 2, requestId: 'attach-plan', documentId: 'plan', name: 'plan.txt', mediaType: 'text/plain', bytesBase64: plan.toString('base64') };
  const post = await catalogRoute(t, f);
  const held = sharing(`synthetic jobs save locked at ${join(f.directory, 'jobs.json')}`, 'EBUSY');
  const saves = jobSaves(t, f.directory, () => { throw held; });

  const refusal = await post(input);
  assert.equal(refusal.status, 423);
  assert.equal(refusal.answer.ok, false);
  if (!refusal.answer.ok) {
    assert.equal(refusal.answer.error.code, 'job_save_busy');
    assert.deepEqual(refusal.answer.error.details, { jobId: jobA });
    assert.match(refusal.answer.error.message, /not committed.*Send the same request again/);
    assert.equal(refusal.answer.error.message.includes(f.directory), false, 'no local path is exposed');
  }
  assert.equal(saves.calls(), 5, 'the store\'s bounded schedule');
  // The previous jobs.json, revision and files stay; no receipt was recorded for the failed revision.
  assert.deepEqual(f.jobs(), jobsBefore);
  assert.equal(f.revision(jobA), 2);
  assert.deepEqual(f.store.readJob(jobA)!.history.map(({ opId }) => opId), ['attach-saved']);
  for (const [name, bytes] of savedFiles) assert.deepEqual(readFileSync(join(f.folder(jobA), name)), bytes);
  // The attachment prepared for it stays whole for the exact same request.
  assert.deepEqual(readFileSync(join(f.folder(jobA), 'plan')), plan);
  const prepared = lstatSync(join(f.folder(jobA), 'plan'), { bigint: true });

  saves.release();
  const committed = await post(input);
  assert.equal(committed.status, 200);
  const first = ok(committed.answer);
  assert.deepEqual([first.revision, first.replayed], [3, false]);
  const replay = ok((await post(input)).answer);
  assert.deepEqual([replay.revision, replay.replayed], [3, true]);
  // The same attachment bytes were used, not replaced.
  const after = lstatSync(join(f.folder(jobA), 'plan'), { bigint: true });
  assert.deepEqual([after.dev, after.ino], [prepared.dev, prepared.ino]);
  assert.deepEqual(f.store.readJob(jobA)!.history.map(({ opId }) => opId), ['attach-saved', 'attach-plan']);
  assert.deepEqual(f.intents(), []);
});

test('document.attach: a briefly held job save is waited out and commits one revision', (t) => {
  const f = custody(t);
  const saves = jobSaves(t, f.directory, (from, rename, count) => {
    if (count <= 2) throw sharing('synthetic jobs save locked', 'EACCES');
    rename(from, join(f.directory, 'jobs.json'));
  });
  assert.equal(ok(f.attach(jobA, 'plan', Buffer.from('synthetic plan bytes\n'), 'attach-plan')).revision, 2);
  assert.equal(saves.calls(), 3);
  assert.deepEqual(f.store.readJob(jobA)!.history.map(({ revision }) => revision), [2]);
});

test('document.attach: another job save error gets one attempt and keeps its own error', (t) => {
  const f = custody(t);
  const jobsBefore = f.jobs();
  const failure = sharing('synthetic jobs save failure', 'EIO');
  const saves = jobSaves(t, f.directory, () => { throw failure; });
  assert.throws(() => f.attach(jobA, 'plan', Buffer.from('synthetic plan bytes\n'), 'attach-plan'), (error) => error === failure);
  assert.equal(saves.calls(), 1);
  assert.deepEqual(f.jobs(), jobsBefore);
});

test('document.attach: a held write of the jobs.json temp file keeps its own error', (t) => {
  const f = custody(t);
  const jobsBefore = f.jobs();
  const held = sharing('synthetic jobs temp write refused', 'EPERM');
  // The Jobs store stages each save under its own name, `jobs.json.<uuid>.tmp` (see jobs-stage); refuse creating it.
  intercept(t, 'openSync', (open) => ((...args: Parameters<typeof fs.openSync>) => {
    if (typeof args[0] === 'string' && /^jobs\.json\.[0-9a-f-]{36}\.tmp$/.test(basename(args[0]))) throw held;
    return open(...args);
  }) as typeof open);
  assert.throws(() => f.attach(jobA, 'plan', Buffer.from('synthetic plan bytes\n'), 'attach-plan'), (error) => error === held);
  assert.deepEqual(f.jobs(), jobsBefore);
});

test('other job writes answer the same job-save refusal', (t) => {
  const f = custody(t);
  const held = sharing('synthetic jobs save locked', 'EBUSY');
  jobSaves(t, f.directory, () => { throw held; });
  const answer = f.call('job.update_details', { jobId: jobA, baseRevision: 1, requestId: 'rename-site', siteLabel: '200 Synthetic Street' });
  refused(answer, 'job_save_busy');
  assert.equal(httpStatus(answer), 423);
  assert.equal(f.revision(jobA), 1);
});

test('native Windows: a real sharing lock on the jobs.json temp file through every attempt answers 423, then the same request saves once', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = custody(t);
  const signals = mkdtempSync(join(tmpdir(), 'projects-jobs-lock-'));
  t.after(() => rmSync(signals, { recursive: true, force: true }));
  const jobsBefore = f.jobs();
  const plan = Buffer.from('synthetic plan bytes\n');
  const codes: string[] = [];
  let helper: ReturnType<typeof holdNatively> | undefined;
  const saves = jobSaves(t, f.directory, (from, rename) => {
    helper ??= holdNatively(from, signals);
    try {
      rename(from, join(f.directory, 'jobs.json'));
    } catch (error) {
      codes.push((error as NodeJS.ErrnoException).code ?? 'unknown');
      throw error;
    }
  });
  const busy = f.attach(jobA, 'plan', plan, 'attach-plan');
  refused(busy, 'job_save_busy');
  assert.equal(httpStatus(busy), 423);
  assert.equal(codes.length, 5, JSON.stringify(codes));
  assert.ok(codes.every((code) => ['EPERM', 'EBUSY', 'EACCES'].includes(code)), JSON.stringify(codes));
  assert.deepEqual(f.jobs(), jobsBefore);
  assert.equal(f.revision(jobA), 1);

  helper!.release();
  await helper!.exited;
  saves.release();
  assert.equal(ok(f.attach(jobA, 'plan', plan, 'attach-plan')).revision, 2);
  const replay = ok(f.attach(jobA, 'plan', plan, 'attach-plan'));
  assert.deepEqual([replay.revision, replay.replayed], [2, true]);
  t.diagnostic(`native jobs.json rename codes: ${codes.join(',')}`);
});
