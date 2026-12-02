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
