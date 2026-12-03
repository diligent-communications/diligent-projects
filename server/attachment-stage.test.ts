import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs, {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { recoverAttachmentStages } from './attachment-stage.ts';
import { createJobStore, hashBytes, type JobStore } from './job-store.ts';
import { startLocalApi } from './listen.ts';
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

async function upload(t: TestContext, route: string, store: JobStore, input = request,
  onError: (error: unknown) => void = () => {}) {
  const server = createServer((req, res) => {
    handleApi(store, req, res).catch((error: unknown) => {
      onError(error);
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
  const body = JSON.stringify(route === 'app' ? {
    document: { ...document, id: input.documentId, name: input.name, mediaType: input.mediaType },
    bytesBase64: input.bytesBase64,
  } : { input, actor: { kind: 'agent' } });
  return () => fetch(`http://127.0.0.1:${address.port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(8000),
  });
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
    const send = await upload(t, route, f.store);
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

test('an interrupted first receipt write prevents publication and reports unverified custody', (t) => {
  const f = fixture(t);
  const recording = Object.assign(new Error('ownership file unavailable'), { code: 'EIO' });
  const cleanup = Object.assign(new Error('cannot discard'), { code: 'EPERM' });
  const write = fs.writeFileSync;
  const remove = fs.rmSync;
  const warning = t.mock.method(process, 'emitWarning', (_message: string, _options: { code?: string }) => {});
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof writeFileSync>) => {
    const [path, data, options] = args;
    if (typeof path === 'number' && typeof data === 'string' && data.includes('job-attachment-stage/v2')) {
      write(path, data.slice(0, 16), options);
      throw recording;
    }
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
  const unproven = readdirSync(f.stageRoot);
  assert.equal(unproven.length, 2);
  assert.equal(readFileSync(join(f.stageRoot, unproven.find((name) => name.endsWith('.bytes'))!)).length, 0);
  assert.equal(warning.mock.callCount(), 1);
  assert.equal(warning.mock.calls[0]?.arguments[1]?.code, 'ATTACHMENT_STAGE_CUSTODY_UNVERIFIED');
  t.mock.restoreAll();
  syncBuiltinESMExports();
  recoverAttachmentStages(f.directory);
  assert.deepEqual(readdirSync(f.stageRoot), unproven);
});

test('a caught partial write can be sealed and cleaned by another listener after unlock', async (t) => {
  const f = fixture(t);
  const failed = Object.assign(new Error('short attachment write'), { code: 'EIO' });
  const prefix = bytes.subarray(0, 5);
  const write = fs.writeFileSync;
  const remove = fs.rmSync;
  const stub = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof writeFileSync>) => {
    const [fd, data, options] = args;
    if (typeof fd === 'number' && Buffer.isBuffer(data) && data.equals(bytes)) {
      write(fd, prefix, options);
      throw failed;
    }
    write(...args);
  });
  const lock = t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
    if (typeof path === 'string' && dirname(path) === f.stageRoot && path.endsWith('.bytes')) throw new Error('held');
    remove(path, options);
  });
  syncBuiltinESMExports();
  assert.throws(f.call, (error) => error === failed);
  assert.equal(existsSync(f.destination), false);
  assert.equal(f.store.readJob(jobId)?.revision, 1);
  const [stage, record] = readdirSync(f.stageRoot);
  assert.match(stage, /\.bytes$/);
  assert.match(record, /\.json$/);
  assert.deepEqual(readFileSync(join(f.stageRoot, stage)), prefix);
  stub.mock.restore();
  lock.mock.restore();
  syncBuiltinESMExports();
  const server = startLocalApi(f.directory, 0);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  assert.deepEqual(readdirSync(f.stageRoot), []);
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

test('attachment cleanup preserves active, replaced and changed stages, and a changed receipt', (t) => {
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
  const pendingThird = readdirSync(f.stageRoot);
  const third = f.store.stageDocument(jobId, 'third', bytes, hashBytes(bytes));
  assert.throws(() => third.discard(), /stage held/);
  const pendingFourth = readdirSync(f.stageRoot);
  const fourth = f.store.stageDocument(jobId, 'fourth', bytes, hashBytes(bytes));
  assert.throws(() => fourth.discard(), /stage held/);
  blocked.mock.restore();
  syncBuiltinESMExports();
  const reused = join(f.stageRoot, activeEntries.find((name) => name.endsWith('.bytes'))!);
  const changed = join(f.stageRoot, pendingThird.find((name) => name.endsWith('.bytes') && !activeEntries.includes(name))!);
  const touched = join(f.stageRoot, pendingFourth.find((name) => name.endsWith('.bytes') && !pendingThird.includes(name))!);
  const receipt = join(f.stageRoot, readdirSync(f.stageRoot).find((name) => name.endsWith('.json') && !pendingFourth.includes(name))!);
  const unrelated = join(f.stageRoot, 'e9cfd972-cd44-4fea-855f-3d29ee5d6593.bytes');
  writeFileSync(unrelated, bytes);
  renameSync(reused, reused + '.moved');
  writeFileSync(reused, bytes);
  writeFileSync(changed, Buffer.alloc(bytes.length, 65));
  const time = new Date(946684800000);
  utimesSync(touched, time, time);
  const editedReceipt = readFileSync(receipt, 'utf8').replace('"documentId":"fourth"', '"documentId":"different"');
  writeFileSync(receipt, editedReceipt);
  const before = readdirSync(f.stageRoot);
  recoverAttachmentStages(f.directory);
  assert.deepEqual(readdirSync(f.stageRoot), before);
  assert.deepEqual(readFileSync(unrelated), bytes);
  assert.deepEqual(readFileSync(reused), bytes);
  assert.deepEqual(readFileSync(reused + '.moved'), bytes);
  assert.deepEqual(readFileSync(changed), Buffer.alloc(bytes.length, 65));
  assert.deepEqual(readFileSync(touched), bytes);
  assert.equal(readFileSync(receipt, 'utf8'), editedReceipt);
});

test('a running listener cleans a stage on its idle interval, and a failed bind never recovers it', async (t) => {
  const f = fixture(t);
  const staged = f.store.stageDocument(jobId, document.id, bytes, hashBytes(bytes));
  const entries = readdirSync(f.stageRoot);
  const stage = join(f.stageRoot, entries.find((name) => name.endsWith('.bytes'))!);
  const remove = fs.rmSync;
  let locked = true;
  const guard = t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
    if (path === stage && locked) throw new Error('stage held');
    remove(path, options);
  });
  syncBuiltinESMExports();
  assert.throws(staged.discard, /stage held/);

  t.mock.timers.enable({ apis: ['setInterval'] });
  const incumbent = startLocalApi(f.directory, 0);
  t.after(() => new Promise<void>((resolve) => incumbent.close(() => resolve())));
  await once(incumbent, 'listening');
  assert.deepEqual(readdirSync(f.stageRoot), entries);
  const address = incumbent.address();
  assert.ok(address && typeof address !== 'string');
  const guardedRemovals = () => guard.mock.calls.filter(({ arguments: args }) => args[0] === stage).length;
  const startupAttempts = guardedRemovals();
  locked = false;
  const duplicate = startLocalApi(f.directory, address.port);
  const [error] = await once(duplicate, 'error');
  assert.equal(error.code, 'EADDRINUSE');
  assert.equal(guardedRemovals(), startupAttempts);
  assert.deepEqual(readdirSync(f.stageRoot), entries);

  t.mock.timers.tick(30_000);
  assert.deepEqual(readdirSync(f.stageRoot), []);
  assert.equal(f.store.readJob(jobId)?.revision, 1);
  assert.equal(existsSync(f.destination), false);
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

test('metadata aliases leave saved attachment files intact', (t) => {
  const f = fixture(t);
  const sidecar = join(dirname(f.destination), 'old.json');
  const saved = readFileSync(sidecar);
  assert.throws(() => storeDocument(f.store, jobId, { ...document, id: 'old.json' }, saved),
    { code: 'document_id_exists' });
  assert.deepEqual(readFileSync(sidecar), saved);
  assert.equal(existsSync(sidecar + '.json'), false);
});

for (const linkedParent of ['documents', 'job'] as const) {
  test(`listener startup and idle recovery skip a linked ${linkedParent} parent`, async (t) => {
    const f = fixture(t);
    const remove = fs.rmSync;
    const hold = t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
      if (typeof path === 'string' && dirname(path) === f.stageRoot) throw new Error('receipt held');
      remove(path, options);
    });
    syncBuiltinESMExports();
    f.store.putDocument(jobId, document, bytes);
    hold.mock.restore();
    syncBuiltinESMExports();
    const [record] = readdirSync(f.stageRoot);
    assert.match(record, /\.json$/);

    const folder = dirname(f.destination);
    const parent = linkedParent === 'job' ? folder : dirname(folder);
    const moved = join(f.directory, 'redirected-' + linkedParent);
    renameSync(parent, moved);
    symlinkSync(moved, parent, 'junction');
    const metaPath = f.destination + '.json';
    const expectedMeta = readFileSync(metaPath);
    const inspect = fs.lstatSync;
    const traverse = Object.assign(new Error('redirected child inspected'), { code: 'EIO' });
    let redirectedInspections = 0;
    let redirected = true;
    t.mock.method(fs, 'lstatSync', (path: fs.PathLike, options?: fs.StatOptions) => {
      if (redirected && typeof path === 'string'
        && (path === f.destination || path === metaPath || (linkedParent === 'documents' && path === folder))) {
        redirectedInspections += 1;
        throw traverse;
      }
      return inspect(path, options);
    });
    syncBuiltinESMExports();
    t.mock.timers.enable({ apis: ['setInterval'] });
    const listener = startLocalApi(f.directory, 0);
    t.after(() => new Promise<void>((resolve) => listener.close(() => resolve())));
    await once(listener, 'listening');
    const startupInspections = redirectedInspections;
    assert.deepEqual(readdirSync(f.stageRoot), [record]);
    t.mock.timers.tick(30_000);
    assert.deepEqual([startupInspections, redirectedInspections - startupInspections], [0, 0]);
    assert.deepEqual(readdirSync(f.stageRoot), [record]);
    assert.deepEqual(readFileSync(f.destination), bytes);
    assert.deepEqual(readFileSync(metaPath), expectedMeta);

    redirected = false;
    rmSync(parent);
    renameSync(moved, parent);
    t.mock.timers.tick(30_000);
    assert.deepEqual(readdirSync(f.stageRoot), []);
    assert.deepEqual(f.store.readDocument(jobId, document.id)?.bytes, bytes);
  });
}

for (const route of ['app', 'catalog']) {
  test(`${route} refuses a metadata alias while the competing publication receipt cannot be read`, async (t) => {
    const f = fixture(t);
    const path = f.destination;
    const metaPath = path + '.json';
    const nestedPath = metaPath + '.json';
    const metaBytes = Buffer.from(`${JSON.stringify({ ...document, byteLength: bytes.length, sha256: hashBytes(bytes) })}\n`);
    const aliasRequest = { ...request, documentId: document.id + '.json', name: 'alias.json',
      mediaType: 'application/json', bytesBase64: metaBytes.toString('base64'), requestId: 'same-alias-request' };
    const rename = fs.renameSync;
    const read = fs.readFileSync;
    const failed = Object.assign(new Error('metadata held'), { code: 'EBUSY' });
    const renameGuard = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if ((to === metaPath || to === nestedPath) && typeof from === 'string'
        && dirname(from) === dirname(path)) throw failed;
      rename(from, to);
    });
    syncBuiltinESMExports();
    const original = await upload(t, route, f.store);
    const alias = await upload(t, route, f.store, aliasRequest);
    assert.equal((await original()).status, 500);
    assert.equal((await alias()).status, 500);
    renameGuard.mock.restore();
    syncBuiltinESMExports();

    const records = readdirSync(f.stageRoot);
    assert.equal(records.length, 2);
    const locked = records.map((name) => join(f.stageRoot, name))
      .find((receipt) => readFileSync(receipt, 'utf8').includes('"documentId":"new.json"'));
    assert.ok(locked);
    const before = readFileSync(f.jobPath);
    const receiptGuard = t.mock.method(fs, 'readFileSync', (file: Parameters<typeof read>[0], options?: Parameters<typeof read>[1]) => {
      if (file === locked) throw Object.assign(new Error('receipt read held'), { code: 'EBUSY' });
      return options === undefined ? read(file) : read(file, options);
    });
    syncBuiltinESMExports();
    const refused = await original();
    assert.equal(refused.status, 409, await refused.text());
    assert.deepEqual(readdirSync(f.stageRoot), records);
    assert.deepEqual(readFileSync(f.jobPath), before);
    assert.deepEqual(readFileSync(path), bytes);
    assert.deepEqual(readFileSync(metaPath), metaBytes);
    assert.equal(existsSync(nestedPath), false);

    receiptGuard.mock.restore();
    syncBuiltinESMExports();
    const reopened = createJobStore(f.directory);
    recoverAttachmentStages(reopened.directory);
    assert.deepEqual(readdirSync(f.stageRoot), records);
    const retry = await upload(t, route, reopened, aliasRequest);
    const accepted = await retry();
    assert.equal(accepted.status, 200, await accepted.text());
    const replay = await retry();
    assert.equal(replay.status, 200);
    if (route === 'catalog') assert.equal((await replay.json()).result.replayed, true);
    assert.deepEqual(reopened.readDocument(jobId, aliasRequest.documentId)?.bytes, metaBytes);
    assert.deepEqual(readFileSync(path), bytes);
    assert.equal(reopened.readJob(jobId)?.revision, route === 'catalog' ? 2 : 1);
    recoverAttachmentStages(reopened.directory);
    assert.deepEqual(readdirSync(f.stageRoot), records.filter((name) => join(f.stageRoot, name) !== locked),
      'the original receipt remains while its sidecar path is occupied');
  });

  test(`${route} keeps the exact destination inspection error when its discard also fails`, async (t) => {
    const f = fixture(t);
    const inspect = fs.lstatSync;
    const remove = fs.rmSync;
    const original = Object.assign(new Error('destination could not be inspected'), { code: 'EIO' });
    const cleanup = Object.assign(new Error('stage is still held'), { code: 'EPERM' });
    let caught: unknown;
    const send = await upload(t, route, f.store, request, (error) => { caught = error; });
    const inspectGuard = t.mock.method(fs, 'lstatSync', (path: fs.PathLike, options?: fs.StatOptions) => {
      if (path === f.destination) throw original;
      return inspect(path, options);
    });
    const removeGuard = t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
      if (typeof path === 'string' && dirname(path) === f.stageRoot && path.endsWith('.bytes')) throw cleanup;
      remove(path, options);
    });
    syncBuiltinESMExports();
    assert.equal((await send()).status, 500);
    assert.equal(caught, original);
    assert.equal(removeGuard.mock.callCount(), 1);
    assert.deepEqual(readdirSync(f.stageRoot).map((name) => name.slice(36)), ['.bytes', '.json']);
    assert.deepEqual(f.store.readDocument(jobId, 'old')?.bytes, older);
    assert.equal(existsSync(f.destination), false);
    assert.equal(f.store.readJob(jobId)?.revision, 1);
    inspectGuard.mock.restore();
    removeGuard.mock.restore();
    syncBuiltinESMExports();
    recoverAttachmentStages(f.directory);
    assert.deepEqual(readdirSync(f.stageRoot), []);
  });

  for (const payloadKind of ['id-only', 'complete schema', 'replaced id-only'] as const) {
    test(`${route} checks ${payloadKind} JSON after its own metadata rename fails`, async (t) => {
      const f = fixture(t);
      const id = 'proof.json';
      const old = JSON.stringify({ id: 'proof' });
      const full = JSON.stringify({ ...document, id: 'proof', byteLength: older.length, sha256: hashBytes(older) });
      const payload = Buffer.from(payloadKind === 'complete schema' ? full : old);
      const path = join(dirname(f.destination), id);
      const sidecar = path + '.json';
      const input = { ...request, documentId: id, name: id, mediaType: 'application/json', bytesBase64: payload.toString('base64') };
      const original = Object.assign(new Error('metadata rename failed'), { code: 'EBUSY' });
      const rename = fs.renameSync;
      let blocked = true;
      let caught: unknown;
      const guard = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        if (blocked && to === sidecar) throw original;
        rename(from, to);
      });
      syncBuiltinESMExports();
      const send = await upload(t, route, f.store, input, (error) => { caught = error; });
      assert.equal((await send()).status, 500);
      assert.equal(caught, original);
      assert.equal(guard.mock.calls.filter(({ arguments: args }) => args[1] === path).length, 1);
      assert.deepEqual(readFileSync(path), payload);
      assert.equal(existsSync(sidecar), false);
      assert.equal(f.store.readJob(jobId)?.revision, 1);

      blocked = false;
      const reopened = createJobStore(f.directory);
      if (payloadKind === 'replaced id-only') {
        renameSync(path, path + '.moved');
        writeFileSync(path, payload);
      }
      recoverAttachmentStages(reopened.directory);
      const replay = await upload(t, route, reopened, input);
      const result = await replay();
      if (payloadKind === 'replaced id-only') {
        assert.equal(result.status, 409, await result.text());
        assert.deepEqual(readFileSync(path), payload);
        assert.deepEqual(readFileSync(path + '.moved'), payload);
        assert.equal(existsSync(sidecar), false);
        assert.equal(reopened.readJob(jobId)?.revision, 1);
        assert.equal(readdirSync(f.stageRoot).length, 1);
        return;
      }
      assert.equal(result.status, 200, await result.text());
      assert.equal((await replay()).status, 200);
      assert.equal(guard.mock.calls.filter(({ arguments: args }) => args[1] === path).length, 1);
      assert.deepEqual(reopened.readDocument(jobId, id)?.bytes, payload);
      assert.deepEqual(reopened.readDocument(jobId, 'old')?.bytes, older);
      assert.deepEqual(readdirSync(f.stageRoot), []);
      assert.equal(reopened.readJob(jobId)?.revision, route === 'app' ? 1 : 2);
    });
  }
}
