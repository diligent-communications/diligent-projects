import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { claimFileName, claimKind, storeClaimName } from './store-owner.ts';

const module = new URL('./store-owner.ts', import.meta.url).href;
// Runs the claim as macOS would. Only the platform the claim reads changes; the lock itself is the host's own.
const asDarwin = `data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'darwin' });")}`;

test('every platform gets a claim it can hold: a pipe on Windows, an abstract socket on Linux, a locked file elsewhere', (t) => {
  assert.equal(claimKind('win32'), 'pipe');
  assert.equal(claimKind('linux'), 'abstract');
  for (const platform of ['darwin', 'freebsd', 'openbsd', 'netbsd', 'aix', 'sunos'] as NodeJS.Platform[]) {
    assert.equal(claimKind(platform), 'file', platform);
    // libuv accepts a leading NUL (an abstract socket) only on Linux; no other system may be handed one.
    assert.throws(() => storeClaimName(tmpdir(), platform), /is the file \.listener-claim\.tmp/, platform);
  }
  const folder = mkdtempSync(join(tmpdir(), 'projects-claim-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  assert.match(storeClaimName(folder, 'win32'), /^\\\\\.\\pipe\\diligent-projects-store-[0-9a-f]{40}$/);
  assert.match(storeClaimName(folder, 'linux'), /^\0diligent-projects-store-[0-9a-f]{40}$/);
});

type Claim = { held: boolean; inUse?: boolean; message?: string; exited: Promise<unknown>; kill: () => void };

/** Every claim process a test started, ended before its folder is removed: Windows keeps a file a live process holds. */
const ended = new WeakMap<TestContext, (() => Promise<void>)[]>();

function claim(t: TestContext, folder: string, darwin: boolean) {
  const code = `import { claimStore } from ${JSON.stringify(module)};
claimStore(process.argv[1], () => { console.log(JSON.stringify({ held: true })); setInterval(() => {}, 1000); },
  (error, inUse) => { console.log(JSON.stringify({ held: false, inUse, message: error.message })); process.exit(1); });`;
  const child = spawn(process.execPath, [
    '--experimental-strip-types', ...(darwin ? ['--import', asDarwin] : []), '--input-type=module', '-e', code, folder,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((done) => child.once('close', done));
  const kill = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); };
  ended.set(t, [...(ended.get(t) ?? []), async () => { kill(); await exited; }]);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  return new Promise<Claim>((resolve, reject) => {
    child.stdout.setEncoding('utf8').once('data', (line: string) => resolve({ ...JSON.parse(line), exited, kill }));
    child.once('close', (status) => reject(new Error(`claim exited ${status} with no answer: ${stderr}`)));
  });
}

function contents(folder: string) {
  return readdirSync(folder).sort().map((name) => `${name}:${statSync(join(folder, name)).size}:${readFileSync(join(folder, name)).toString('base64')}`);
}

for (const darwin of [false, true]) {
  const label = darwin ? 'the macOS file claim' : `this host's own ${claimKind()} claim`;
  test(`${label}: one holder per folder by any name, others refused untouched, released by a crash, one winner when starts collide`, { timeout: 60000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'projects-claim-'));
    t.after(async () => {
      await Promise.all((ended.get(t) ?? []).map((end) => end()));
      rmSync(root, { recursive: true, force: true });
    });
    const folder = join(root, 'stores', 'shared');
    mkdirSync(folder, { recursive: true });
    mkdirSync(join(root, 'stores', 'other'));
    symlinkSync(join(root, 'stores'), join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');

    const first = await claim(t, folder, darwin);
    assert.equal(first.held, true, first.message);
    assert.deepEqual(readdirSync(folder), darwin ? [claimFileName] : [], 'nothing else is written into the folder');
    const before = contents(folder);
    for (const name of [folder, join(root, 'alias', 'shared'), join(root, 'stores', 'other', '..', 'shared')]) {
      const competing = await claim(t, name, darwin);
      assert.equal(competing.held, false, name);
      assert.equal(competing.inUse, true, `${name}: ${competing.message}`);
      assert.deepEqual(contents(folder), before, `${name}: the refused start changed nothing`);
    }
    const other = await claim(t, join(root, 'stores', 'other'), darwin);
    assert.equal(other.held, true, 'a different folder has its own claim');

    first.kill();
    await first.exited;
    const next = await claim(t, join(root, 'alias', 'shared'), darwin);
    assert.equal(next.held, true, 'a crash leaves nothing that keeps the folder closed');
    next.kill();
    await next.exited;

    // Starts that collide on a folder whose holder has just died: exactly one wins, every time, and none deletes it.
    for (let round = 0; round < 5; round += 1) {
      const claims = await Promise.all([claim(t, folder, darwin), claim(t, folder, darwin), claim(t, folder, darwin)]);
      assert.equal(claims.filter((item) => item.held).length, 1, `round ${round}: ${JSON.stringify(claims.map((item) => item.message))}`);
      assert.ok(claims.filter((item) => !item.held).every((item) => item.inUse));
      assert.deepEqual(readdirSync(folder), darwin ? [claimFileName] : []);
      for (const item of claims) item.kill();
      await Promise.all(claims.map((item) => item.exited));
    }
  });
}
