import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { httpStatus, runOperation } from './operations.ts';
import { replaceStoreFile } from './store-write.ts';

test('file contention preserves the saved revision until the same request can be saved', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-busy-'));
  const path = join(directory, 'theme.json');
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch(() => {
      response.writeHead(500).end();
    });
  });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    rmSync(directory, { recursive: true, force: true });
  });
  await once(server, 'listening');

  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/operations/theme.choose`;
  const choose = (baseRevision: number, requestId: string, mode: string) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ actor: { kind: 'person' }, input: { baseRevision, requestId, mode } }),
  });

  const rename = fs.renameSync;
  let revision = 1;
  assert.equal((await choose(revision++, 'initial-theme', 'dark')).status, 200);
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    await t.test(code, async (t) => {
      let failures = Infinity;
      let attempts = 0;
      t.mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
        if (target === path) {
          attempts++;
          if (failures-- > 0) throw Object.assign(new Error(code), { code });
        }
        return rename(source, target);
      });
      const wait = t.mock.method(Atomics, 'wait', () => 'timed-out');
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });

      const original = readFileSync(path);
      const requestId = `choose-${code}`;
      const mode = revision % 2 === 0 ? 'light' : 'dark';
      const refused = await choose(revision, requestId, mode);
      assert.equal(refused.status, 423);
      assert.deepEqual(await refused.json(), {
        ok: false, operation: 'theme.choose',
        error: { code: 'store_busy', message: 'The saved file is busy. Try saving again.' },
      });
      assert.ok(attempts > 1);
      const delays = wait.mock.calls.map(({ arguments: args }) => args[3] ?? 0);
      assert.equal(attempts, delays.length + 1);
      assert.ok(delays.every((delay, index) => delay > (delays[index - 1] ?? 0)));
      assert.ok(delays.reduce((sum, delay) => sum + delay, 0) <= 2_000);
      assert.deepEqual(readFileSync(path), original);
      assert.deepEqual(readdirSync(directory), ['theme.json']);

      failures = 2;
      attempts = 0;
      const saved = await choose(revision, requestId, mode);
      assert.equal(saved.status, 200);
      assert.equal((await saved.json()).result.revision, revision + 1);
      assert.equal(attempts, 3);
      const replay = await choose(revision, requestId, mode);
      assert.equal(replay.status, 200);
      assert.equal((await replay.json()).result.replayed, true);
      assert.equal(attempts, 3);
      const disk = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(disk.revision, revision + 1);
      assert.equal(disk.history.filter((entry: { requestId: string }) => entry.requestId === requestId).length, 1);
      revision++;
    });
  }

  await t.test('unrelated rename failure', async (t) => {
    const original = readFileSync(path);
    const rename = t.mock.method(fs, 'renameSync', () => {
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    assert.equal((await choose(revision, 'io-error', 'light')).status, 500);
    assert.equal(rename.mock.callCount(), 1);
    assert.deepEqual(readFileSync(path), original);
    assert.deepEqual(readdirSync(directory), ['theme.json']);
  });
});

test('blocked staging cleanup preserves the busy refusal and a later save clears the leftover', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-stage-'));
  const destination = join(directory, 'theme.json');
  const rename = fs.renameSync;
  const remove = fs.rmSync;
  const write = fs.writeFileSync;
  let locked: fs.PathLike | undefined;
  let cleanupBlocked = true;
  replaceStoreFile(destination, 'saved');
  t.mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
    if (target === destination && (!locked || source === locked)) {
      locked = source;
      throw Object.assign(new Error('busy rename'), { code: 'EPERM' });
    }
    return rename(source, target);
  });
  t.mock.method(fs, 'rmSync', (path: fs.PathLike, options?: fs.RmOptions) => {
    if (path === locked && cleanupBlocked) throw Object.assign(new Error('busy cleanup'), { code: 'EBUSY' });
    return remove(path, options);
  });
  t.mock.method(fs, 'writeFileSync', (path: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
    if (path === locked) throw new Error('The abandoned stage was opened again');
    return write(path, data, options);
  });
  t.mock.method(Atomics, 'wait', () => 'timed-out');
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(directory, { recursive: true, force: true });
  });

  assert.throws(() => replaceStoreFile(destination, 'refused'), { code: 'store_busy' });
  assert.equal(readFileSync(destination, 'utf8'), 'saved');
  assert.equal(readdirSync(directory).length, 2);
  replaceStoreFile(destination, 'saved while the leftover is locked');
  assert.equal(readFileSync(destination, 'utf8'), 'saved while the leftover is locked');
  assert.equal(readdirSync(directory).length, 2);
  cleanupBlocked = false;
  replaceStoreFile(destination, 'saved after unlock');
  assert.deepEqual(readdirSync(directory), ['theme.json']);
});

test('busy document publication, sidecar and job writes report what was saved and retry the original attach', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-partial-attach-'));
  const store = createJobStore(directory);
  const actor = { kind: 'agent' } as const;
  const jobId = 'SYN-ATTACH';
  const documentId = 'doc-sample';
  const call = (operation: string, input: Record<string, unknown>) => runOperation(store, operation, { jobId, ...input }, actor);
  assert.equal(call('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' }).ok, true);
  const jobsPath = join(directory, 'jobs.json');
  const bytesPath = join(directory, 'documents', jobId, documentId);
  const metaPath = `${bytesPath}.json`;
  const original = readFileSync(jobsPath);
  const rename = fs.renameSync;
  let blocked: string | undefined = bytesPath;
  let documentPublications = 0;
  t.mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
    if (target === blocked) throw Object.assign(new Error('busy destination'), { code: 'EACCES' });
    if (target === bytesPath) documentPublications++;
    return rename(source, target);
  });
  t.mock.method(Atomics, 'wait', () => 'timed-out');
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(directory, { recursive: true, force: true });
  });

  const request = { baseRevision: 1, requestId: 'attach-sample', documentId, name: 'sample.txt', bytesBase64: 'c2FtcGxl' };
  const unpublished = call('document.attach', request);
  assert.equal(httpStatus(unpublished), 423);
  assert.ok(!unpublished.ok && unpublished.error.code === 'store_busy');
  assert.equal(fs.existsSync(bytesPath), false);
  assert.deepEqual(readFileSync(jobsPath), original);

  blocked = metaPath;
  for (let attempt = 0; attempt < 2; attempt++) {
    const sidecar = call('document.attach', request);
    assert.equal(httpStatus(sidecar), 503);
    assert.ok(!sidecar.ok && sidecar.error.code === 'document_attach_not_saved');
    assert.match(sidecar.error.message, /file record.*same request/);
    assert.deepEqual(sidecar.error.details, { documentStored: true, documentId, requestId: request.requestId });
    assert.equal(readFileSync(bytesPath, 'utf8'), 'sample');
    assert.equal(fs.existsSync(metaPath), false);
    assert.deepEqual(readFileSync(jobsPath), original);
  }

  blocked = jobsPath;
  const partial = call('document.attach', request);
  assert.equal(httpStatus(partial), 503);
  assert.deepEqual(partial, { ok: false, operation: 'document.attach', error: {
    code: 'document_attach_not_saved',
    message: 'Document doc-sample is stored, but the job could not be saved. Send the same request again (same requestId) to finish attaching it.',
    details: { documentStored: true, documentId, requestId: request.requestId },
  } });
  assert.deepEqual(readFileSync(jobsPath), original);
  assert.deepEqual(store.readJob(jobId)?.snapshot.documents, []);
  assert.equal(store.readDocument(jobId, documentId)?.bytes.toString(), 'sample');

  blocked = undefined;
  assert.equal(call('document.attach', request).ok, true);
  const replay = call('document.attach', request);
  assert.equal(replay.ok && (replay.result as { replayed: boolean }).replayed, true);
  const job = store.readJob(jobId);
  assert.equal(job?.revision, 2);
  assert.deepEqual(job?.snapshot.documents.map((document) => document.id), [documentId]);
  assert.equal(job?.history.filter((entry) => entry.opId === request.requestId).length, 1);
  assert.equal(documentPublications, 1);
});
