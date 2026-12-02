import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs, {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { recoverAttachmentStages } from './attachment-stage.ts';
import { createJobStore, hashBytes } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { runOperation, storeDocument } from './operations.ts';

const jobId = 'SYN-ATTACH-STAGE';
const bytes = Buffer.from('synthetic attachment');
const older = Buffer.from('previous synthetic attachment');
const document = { id: 'new', name: 'new.txt', mediaType: 'text/plain', byteLength: 0, sha256: '' };
const busy = 'attachment_publication_busy';
const request = {
  jobId, documentId: document.id, name: document.name, mediaType: document.mediaType, baseRevision: 1,
  requestId: 'same-attachment-request', bytesBase64: bytes.toString('base64'),
};

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-attachment-recovery-'));
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(directory, { recursive: true, force: true });
  });
  const store = createJobStore(directory);
  const call = () => runOperation(store, 'document.attach', request, { kind: 'agent' });
  const seeded = runOperation(store, 'job.create', {
    jobId, customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site',
  }, { kind: 'agent' });
  assert.equal(seeded.ok, true);
  store.putDocument(jobId, { ...document, id: 'old' }, older);
  const stageRoot = join(directory, '.staging-job-attachments');
  const destination = join(directory, 'documents', jobId, document.id);
  const jobPath = join(directory, 'jobs.json');
  return { directory, store, call, destination, jobPath, stageRoot };
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`attachment byte publication retries ${code} on the same stage and saves one revision`, (t) => {
    const f = fixture(t);
    const rename = fs.renameSync;
    const attempts: fs.PathLike[] = [];
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (to === f.destination) {
        attempts.push(from);
        if (attempts.length < 3) throw Object.assign(new Error('synthetic sharing error'), { code });
      }
      rename(from, to);
    });
    syncBuiltinESMExports();
    const first = f.call();
    assert.ok(first.ok);
    const replay = f.call();
    assert.ok(replay.ok);
    assert.match(String(attempts[0]), /\.bytes$/);
    assert.deepEqual(attempts, [attempts[0], attempts[0], attempts[0]]);
    assert.equal(f.store.readJob(jobId)?.revision, 2);
    assert.equal(f.store.readJob(jobId)?.history.filter(({ opId }) => opId === request.requestId).length, 1);
    assert.deepEqual(replay.result, { ...first.result as object, replayed: true });
    assert.deepEqual(readFileSync(f.destination), bytes);
    assert.deepEqual(readdirSync(f.stageRoot), []);
  });
}

for (const route of ['app', 'catalog']) {
  test(`${route} gives an actionable refusal before saving and replays the same attachment after unlock`, async (t) => {
    const f = fixture(t);
    const oldJob = readFileSync(f.jobPath);
    const terminal = Object.assign(new Error('last native sharing error'), { code: 'EACCES' });
    const cleanup = Object.assign(new Error('still held'), { code: 'EPERM' });
    let stage = '';
    let attempts = 0;
    let locked = true;
    const rename = fs.renameSync;
    const remove = fs.rmSync;
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (to === f.destination) {
        attempts += 1;
        if (locked) {
          stage = String(from);
          throw terminal;
        }
      }
      rename(from, to);
    });
    t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
      if (locked && path === stage) throw cleanup;
      remove(path, options);
    });
    syncBuiltinESMExports();
    const server = createServer((req, res) => {
      handleApi(f.store, req, res).catch((error: unknown) => {
        res.writeHead(500);
        res.end(String(error));
      });
    });
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const path = route === 'app' ? `/api/jobs/${jobId}/documents` : '/api/operations/document.attach';
    const body = JSON.stringify(route === 'app' ? { document, bytesBase64: request.bytesBase64 }
      : { input: request, actor: { kind: 'agent' } });
    const send = () => fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(8000),
    });
    const refused = await send();
    assert.equal(refused.status, 423);
    const response = await refused.json();
    if (route === 'app') {
      assert.equal(response.error, busy);
      assert.match(response.reason, /retry the same request/i);
      assert.equal(response.document, undefined);
    } else {
      assert.equal(response.ok, false);
      assert.equal(response.error.code, busy);
      assert.match(response.error.message, /retry the same request/i);
      assert.equal(response.result, undefined);
    }
    assert.equal(attempts, 5);
    const record = stage.replace(/\.bytes$/, '.json');
    assert.ok(existsSync(record));
    assert.deepEqual(readFileSync(stage), bytes);
    assert.deepEqual(readFileSync(f.jobPath), oldJob);
    assert.equal(existsSync(f.destination), false);
    assert.equal(existsSync(f.destination + '.json'), false);
    recoverAttachmentStages(f.directory);
    assert.ok(existsSync(record));
    assert.ok(existsSync(stage));

    locked = false;
    const recovered = await send();
    const accepted = await recovered.json();
    assert.equal(recovered.status, 200, JSON.stringify(accepted));
    const repeated = await send();
    const replay = await repeated.json();
    assert.equal(repeated.status, 200);
    if (route === 'app') {
      assert.deepEqual(replay, accepted);
      assert.equal(f.store.readJob(jobId)?.revision, 1);
    } else {
      assert.equal(accepted.result.revision, 2);
      assert.equal(accepted.result.replayed, false);
      assert.deepEqual(replay.result, { ...accepted.result, replayed: true });
      assert.equal(f.store.readJob(jobId)?.revision, 2);
    }
    assert.equal(attempts, 6);
    assert.deepEqual(readFileSync(f.destination), bytes);
    assert.deepEqual(f.store.readDocument(jobId, 'old')?.bytes, older);
    assert.deepEqual(readdirSync(f.stageRoot), []);
  });
}

test('a failed ownership write prevents publication and surfaces the original error', (t) => {
  const f = fixture(t);
  const recording = Object.assign(new Error('ownership file unavailable'), { code: 'EIO' });
  const cleanup = Object.assign(new Error('cannot discard'), { code: 'EPERM' });
  const write = fs.writeFileSync;
  const remove = fs.rmSync;
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof writeFileSync>) => {
    const [path] = args;
    if (typeof path === 'string' && dirname(path) === f.stageRoot) throw recording;
    write(...args);
  });
  t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
    if (typeof path === 'string' && dirname(path) === f.stageRoot) throw cleanup;
    remove(path, options);
  });
  syncBuiltinESMExports();
  assert.throws(() => f.call(), (error) => error === recording);
  assert.equal(existsSync(f.destination), false);
  assert.equal(f.store.readJob(jobId)?.revision, 1);
  const [unproven] = readdirSync(f.stageRoot);
  assert.match(unproven, /\.bytes$/);
  assert.equal(readFileSync(join(f.stageRoot, unproven)).length, 0);
  recoverAttachmentStages(f.directory);
  assert.deepEqual(readdirSync(f.stageRoot), [unproven]);
});

test('an exhausted byte rename keeps its terminal cause even if the ownership record cannot be removed', (t) => {
  const f = fixture(t);
  const terminal = Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
  const rename = fs.renameSync;
  const remove = fs.rmSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === f.destination) throw terminal;
    rename(from, to);
  });
  const guard = t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
    if (typeof path === 'string' && dirname(path) === f.stageRoot && path.endsWith('.json')) {
      throw Object.assign(new Error('receipt locked'), { code: 'EPERM' });
    }
    remove(path, options);
  });
  syncBuiltinESMExports();
  assert.throws(() => storeDocument(f.store, jobId, document, bytes),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === busy && error.cause === terminal);
  const [record] = readdirSync(f.stageRoot);
  assert.match(record, /\.json$/);
  assert.equal(existsSync(f.destination), false);
  guard.mock.restore();
  syncBuiltinESMExports();
  recoverAttachmentStages(f.directory);
  assert.deepEqual(readdirSync(f.stageRoot), []);
});

test('attachment cleanup preserves an active stage, a reused path and a changed stage', (t) => {
  const f = fixture(t);
  const active = f.store.stageDocument(jobId, 'active', bytes, hashBytes(bytes));
  const activeEntries = readdirSync(f.stageRoot);
  recoverAttachmentStages(f.directory);
  assert.deepEqual(readdirSync(f.stageRoot), activeEntries);
  const remove = fs.rmSync;
  const blocked = t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
    if (typeof path === 'string' && dirname(path) === f.stageRoot && path.endsWith('.bytes')) {
      throw Object.assign(new Error('stage held'), { code: 'EPERM' });
    }
    remove(path, options);
  });
  syncBuiltinESMExports();
  assert.throws(() => active.discard(), /stage held/);
  const second = f.store.stageDocument(jobId, 'second', bytes, hashBytes(bytes));
  assert.throws(() => second.discard(), /stage held/);
  blocked.mock.restore();
  syncBuiltinESMExports();
  const reused = join(f.stageRoot, activeEntries.find((name) => name.endsWith('.bytes'))!);
  const changed = join(f.stageRoot, readdirSync(f.stageRoot).find((name) => name.endsWith('.bytes') && !activeEntries.includes(name))!);
  const unrelated = join(f.stageRoot, 'e9cfd972-cd44-4fea-855f-3d29ee5d6593.bytes');
  writeFileSync(unrelated, bytes);
  renameSync(reused, reused + '.moved');
  writeFileSync(reused, bytes);
  writeFileSync(changed, Buffer.alloc(bytes.length, 65));
  const before = readdirSync(f.stageRoot);
  recoverAttachmentStages(f.directory);
  assert.deepEqual(readdirSync(f.stageRoot), before);
  assert.deepEqual(readFileSync(unrelated), bytes);
  assert.deepEqual(readFileSync(reused), bytes);
  assert.deepEqual(readFileSync(reused + '.moved'), bytes);
  assert.deepEqual(readFileSync(changed), Buffer.alloc(bytes.length, 65));
});

test('a linked stage root cannot redirect attachment recovery or staging', (t) => {
  const f = fixture(t);
  rmdirSync(f.stageRoot);
  const outside = join(f.directory, 'unrelated');
  mkdirSync(outside);
  const unrelated = join(outside, 'unrelated.bytes');
  writeFileSync(unrelated, older);
  symlinkSync(outside, f.stageRoot, 'junction');
  recoverAttachmentStages(f.directory);
  assert.throws(() => f.call(), /attachment_stage_unavailable/);
  assert.deepEqual(readdirSync(outside), ['unrelated.bytes']);
  assert.deepEqual(readFileSync(unrelated), older);
  assert.equal(existsSync(f.destination), false);
});

test('destination inspection errors and metadata aliases leave saved attachment files intact', (t) => {
  const f = fixture(t);
  const sidecar = join(dirname(f.destination), 'old.json');
  const saved = readFileSync(sidecar);
  assert.throws(() => storeDocument(f.store, jobId, { ...document, id: 'old.json' }, saved),
    { code: 'document_id_exists' });
  assert.deepEqual(readFileSync(sidecar), saved);
  assert.equal(existsSync(sidecar + '.json'), false);

  const inspect = fs.lstatSync;
  const refused = Object.assign(new Error('destination could not be inspected'), { code: 'EACCES' });
  const guard = t.mock.method(fs, 'lstatSync', (path: fs.PathLike, options?: fs.StatOptions) => {
    if (path === f.destination) throw refused;
    return inspect(path, options);
  });
  syncBuiltinESMExports();
  assert.throws(() => f.call(), (error) => error === refused);
  guard.mock.restore();
  syncBuiltinESMExports();
  assert.deepEqual(readFileSync(sidecar), saved);
  assert.deepEqual(f.store.readDocument(jobId, 'old')?.bytes, older);
  assert.equal(existsSync(f.destination), false);
  assert.equal(f.store.readJob(jobId)?.revision, 1);
});
