/**
 * Windows business logo publication through the real `billing.set_logo` operation: the bounded rename retry, a
 * persistent refusal that keeps the previous logo, exact same-request retry, and removal of verified stages only.
 * Synthetic data only.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Actor } from '../src/jobs/revision.ts';
import { recoverLogoStages } from './billing-logo.ts';
import { createJobStore } from './job-store.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';

const agent: Actor = { kind: 'agent', label: 'Synthetic agent' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/mQAAAAASUVORK5CYII=', 'base64');
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAACAAMBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AH//Z', 'base64');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const sharing = (message: string, code: string) => Object.assign(new Error(message), { code });

function ok(answer: OperationAnswer) {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as Record<string, any>;
}

const logoSaveBusyText = 'The logo could not be saved because its file is in use by another program. Nothing was saved. Try again.';

/** The named, path-free retryable refusal for a logo publication Windows still held after every attempt. */
function logoBusy(answer: OperationAnswer, directory: string) {
  assert.ok(!answer.ok, JSON.stringify(answer));
  assert.deepEqual([answer.error.code, httpStatus(answer), answer.error.details, answer.error.message], ['logo_save_busy', 423, undefined, logoSaveBusyText]);
  const wire = JSON.stringify(answer);
  assert.equal(wire.includes(JSON.stringify(directory).slice(1, -1)) || wire.includes('synthetic'), false, 'no local path or rename error');
}

/** A store with the PNG logo saved at settings revision 2, and the request that would replace it with the JPEG. */
function logoStore(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-billing-logo-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const jobs = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) => runOperation(jobs, name, input, agent, () => '2026-12-03T12:00:00.000Z', () => '2026-12-03');
  const first = ok(call('billing.set_logo', {
    baseRevision: 1, requestId: 'logo-png', document: { fileName: 'synthetic.png', mediaType: 'image/png' }, documentBase64: png.toString('base64'),
  }));
  assert.equal(first.revision, 2);
  // Settings reads import the document wording on first use; do that now, before any test replaces fs methods.
  ok(call('billing.get_settings'));
  const folder = join(directory, 'billing-logos');
  const replace = {
    baseRevision: 2, requestId: 'logo-jpeg', document: { fileName: 'synthetic.jpg', mediaType: 'image/jpeg' }, documentBase64: jpeg.toString('base64'),
  };
  const billing = () => readFileSync(join(directory, 'billing.json'));
  return {
    directory, folder, call, replace, billing,
    destination: join(folder, digest(jpeg)),
    stages: () => readdirSync(folder).filter((name) => name.endsWith('.tmp')).sort(),
    /** The previous logo and settings are still what was saved before the failed request. */
    previousKept(before: Buffer) {
      assert.deepEqual(billing(), before);
      const settings = ok(call('billing.get_settings'));
      assert.equal(settings.revision, 2);
      assert.equal(settings.logo.sha256, digest(png));
      assert.equal(ok(call('billing.read_logo')).bytesBase64, png.toString('base64'));
      assert.equal(existsSync(join(folder, digest(jpeg))), false);
    },
  };
}

/** Run every rename onto `destination` through `attempt` until released. */
function renamesOnto(t: TestContext, destination: string, attempt: (from: string, rename: typeof fs.renameSync) => void) {
  const rename = fs.renameSync;
  let calls = 0;
  let active = true;
  const mocked = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (active && String(to) === destination) {
      calls += 1;
      attempt(String(from), rename);
      return;
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  const release = () => {
    if (!active) return;
    active = false;
    mocked.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(release);
  return { calls: () => calls, release };
}

/** Fail the removal of logo stages until released, as an open handle would. */
function holdStageRemoval(t: TestContext) {
  const remove = fs.rmSync;
  let active = true;
  const mocked = t.mock.method(fs, 'rmSync', (target: fs.PathLike, options?: fs.RmOptions) => {
    if (active && basename(String(target)).endsWith('.tmp')) throw sharing('synthetic stage still open', 'EBUSY');
    remove(target, options);
  });
  syncBuiltinESMExports();
  const release = () => {
    if (!active) return;
    active = false;
    mocked.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(release);
  return release;
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`a logo replaced through a transient ${code} saves one revision and replays without another rename`, (t) => {
    const f = logoStore(t);
    let failures = 2;
    const renames = renamesOnto(t, f.destination, (from, rename) => {
      if (failures-- > 0) throw sharing(`synthetic ${code} on the logo rename`, code);
      rename(from, f.destination);
    });
    const saved = ok(f.call('billing.set_logo', f.replace));
    assert.equal(saved.revision, 3);
    assert.equal(saved.data.logo.sha256, digest(jpeg));
    assert.equal(renames.calls(), 3);
    assert.deepEqual(f.stages(), []);
    assert.deepEqual(readFileSync(f.destination), jpeg);
    assert.equal(ok(f.call('billing.read_logo')).bytesBase64, jpeg.toString('base64'));
    const replay = ok(f.call('billing.set_logo', f.replace));
    assert.deepEqual([replay.revision, replay.replayed], [3, true]);
    assert.equal(renames.calls(), 3);
    // The earlier logo's bytes stay stored, as before.
    assert.deepEqual(readFileSync(join(f.folder, digest(png))), png);
  });
}

test('a persistent refusal keeps the previous logo and settings, and the same request saves once after release', (t) => {
  const f = logoStore(t);
  const before = f.billing();
  const busy = sharing('synthetic logo rename still locked', 'EBUSY');
  let locked = true;
  const renames = renamesOnto(t, f.destination, (from, rename) => {
    if (locked) throw busy;
    rename(from, f.destination);
  });
  logoBusy(f.call('billing.set_logo', f.replace), f.directory);
  assert.equal(renames.calls(), 5);
  f.previousKept(before);
  // The stage was this request's own and Windows let it go: nothing is left behind.
  assert.deepEqual(f.stages(), []);

  locked = false;
  const saved = ok(f.call('billing.set_logo', f.replace));
  assert.equal(saved.revision, 3);
  assert.equal(renames.calls(), 6);
  const replay = ok(f.call('billing.set_logo', f.replace));
  assert.deepEqual([replay.revision, replay.replayed], [3, true]);
  assert.equal(ok(f.call('billing.get_settings')).revision, 3);
});

test('a stage Windows still holds is kept for later, then removed by the next save once released', (t) => {
  const f = logoStore(t);
  const before = f.billing();
  const busy = sharing('synthetic logo rename still locked', 'EPERM');
  let locked = true;
  renamesOnto(t, f.destination, (from, rename) => {
    if (locked) throw busy;
    rename(from, f.destination);
  });
  const releaseRemoval = holdStageRemoval(t);
  logoBusy(f.call('billing.set_logo', f.replace), f.directory);
  f.previousKept(before);
  const [kept] = f.stages();
  assert.ok(kept, 'the held stage is kept, not lost');
  assert.deepEqual(readFileSync(join(f.folder, kept)), jpeg);

  // A save while it is still held keeps it and still works through a stage of its own.
  locked = false;
  const saved = ok(f.call('billing.set_logo', f.replace));
  assert.equal(saved.revision, 3);
  assert.deepEqual(f.stages(), [kept]);

  // Once Windows lets go, the next save removes it.
  releaseRemoval();
  ok(f.call('billing.set_logo', { ...f.replace, baseRevision: 3, requestId: 'logo-png-again', document: { fileName: 'synthetic.png', mediaType: 'image/png' }, documentBase64: png.toString('base64') }));
  assert.deepEqual(f.stages(), []);
  assert.deepEqual(readFileSync(f.destination), jpeg);
});

test('another rename error is not retried, and its answer is that error', (t) => {
  const f = logoStore(t);
  const before = f.billing();
  const failure = sharing('synthetic rename failure', 'EIO');
  const renames = renamesOnto(t, f.destination, () => { throw failure; });
  assert.throws(() => f.call('billing.set_logo', f.replace), (error) => error === failure);
  assert.equal(renames.calls(), 1);
  f.previousKept(before);
  assert.deepEqual(f.stages(), []);
});

test('only stages whose bytes match the digest in their name are removed, and stored logos never are', (t) => {
  const f = logoStore(t);
  const jpegSha = digest(jpeg);
  const pngSha = digest(png);
  // An older version's fixed stage with whole bytes, a partial stage, a stage with another link, and an unrelated file.
  const legacy = join(f.folder, `${jpegSha}.tmp`);
  const partial = join(f.folder, `${jpegSha}.${randomUUID()}.tmp`);
  const linked = join(f.folder, `${pngSha}.${randomUUID()}.tmp`);
  const unrelated = join(f.folder, 'synthetic-notes.tmp');
  writeFileSync(legacy, jpeg);
  writeFileSync(partial, jpeg.subarray(0, 10));
  writeFileSync(linked, png);
  const otherLink = join(f.directory, 'synthetic-second-link');
  linkSync(linked, otherLink);
  writeFileSync(unrelated, 'synthetic');
  const stored = readFileSync(join(f.folder, pngSha));

  ok(f.call('billing.set_logo', f.replace));
  assert.deepEqual(f.stages(), [basename(linked), basename(partial), basename(unrelated)].sort());
  assert.deepEqual(readFileSync(partial), jpeg.subarray(0, 10));
  assert.deepEqual(readFileSync(join(f.folder, pngSha)), stored);
  assert.deepEqual(readFileSync(f.destination), jpeg);

  // With its other link gone, that stage is verifiably the app's own and goes at the next save.
  unlinkSync(otherLink);
  ok(f.call('billing.set_logo', { ...f.replace, baseRevision: 3, requestId: 'logo-png-again', document: { fileName: 'synthetic.png', mediaType: 'image/png' }, documentBase64: png.toString('base64') }));
  assert.deepEqual(f.stages(), [basename(partial), basename(unrelated)].sort());
});

const uuidStage = /\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

for (const [label, existing] of [['an empty file', Buffer.alloc(0)], ['a file holding the start of the logo', jpeg.subarray(0, 4)]] as const) {
  test(`a refused exclusive stage creation leaves ${label} already at that name untouched`, (t) => {
    const f = logoStore(t);
    const before = f.billing();
    const open = fs.openSync;
    const taken = sharing('synthetic name already taken', 'EEXIST');
    let foreign = '';
    const mocked = t.mock.method(fs, 'openSync', (path: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
      if (!foreign && flags === 'wx' && uuidStage.test(String(path))) {
        // Another file already holds the very name this attempt chose.
        foreign = String(path);
        const fd = open(path, 'w');
        fs.writeSync(fd, existing);
        fs.closeSync(fd);
        throw taken;
      }
      return open(path, flags ?? 'r', mode);
    });
    syncBuiltinESMExports();
    t.after(() => {
      mocked.mock.restore();
      syncBuiltinESMExports();
    });
    assert.throws(() => f.call('billing.set_logo', f.replace), (error) => error === taken);
    assert.ok(foreign);
    assert.deepEqual(readFileSync(foreign), existing, 'a file this attempt did not create is kept');
    f.previousKept(before);
  });
}

test('a write that stops partway removes this call\'s own stage, and keeps a file put in its place', (t) => {
  const f = logoStore(t);
  const before = f.billing();
  const write = fs.writeSync;
  const close = fs.closeSync;
  const full = sharing('synthetic disk full', 'ENOSPC');
  let replace = false;
  let replaced = '';
  const writes = t.mock.method(fs, 'writeSync', ((fd: number, buffer: Buffer, offset: number, length: number) => {
    write(fd, buffer, offset, Math.min(length, 10));
    throw full;
  }) as unknown as typeof fs.writeSync);
  // Windows will not rename a file this call still has open, so the swap happens as soon as the handle closes.
  const closes = t.mock.method(fs, 'closeSync', (fd: number) => {
    close(fd);
    const stage = readdirSync(f.folder).find((name) => uuidStage.test(name));
    if (replace && stage && !replaced) {
      replaced = join(f.folder, stage);
      fs.renameSync(replaced, join(f.directory, 'synthetic-moved-stage'));
      fs.writeFileSync(replaced, jpeg.subarray(0, 10));
    }
  });
  syncBuiltinESMExports();
  t.after(() => {
    writes.mock.restore();
    closes.mock.restore();
    syncBuiltinESMExports();
  });

  assert.throws(() => f.call('billing.set_logo', f.replace), (error) => error === full);
  assert.deepEqual(f.stages(), [], 'the partial stage this call created is removed');
  f.previousKept(before);

  replace = true;
  assert.throws(() => f.call('billing.set_logo', f.replace), (error) => error === full);
  assert.ok(replaced);
  assert.deepEqual(readFileSync(replaced), jpeg.subarray(0, 10), 'a file put in its place is kept');
  f.previousKept(before);
});

for (const [step, failure] of [['listed', 'readdirSync'], ['inspected', 'lstatSync']] as const) {
  test(`a logo folder that cannot be ${step} for maintenance still lets the logo save, replay and repeat`, (t) => {
    const f = logoStore(t);
    const original = fs[failure] as (...args: unknown[]) => unknown;
    const denied = sharing(`synthetic folder ${step} denied`, failure === 'readdirSync' ? 'EACCES' : 'EIO');
    let calls = 0;
    const mocked = t.mock.method(fs, failure, ((...args: unknown[]) => {
      if (String(args[0]) === f.folder) {
        calls += 1;
        throw denied;
      }
      return original(...args);
    }) as never);
    syncBuiltinESMExports();
    t.after(() => {
      mocked.mock.restore();
      syncBuiltinESMExports();
    });
    // A new logo is published, its exact request replays, and an already stored logo is chosen again.
    const saved = ok(f.call('billing.set_logo', f.replace));
    assert.equal(saved.revision, 3);
    assert.deepEqual(readFileSync(f.destination), jpeg);
    const replay = ok(f.call('billing.set_logo', f.replace));
    assert.deepEqual([replay.revision, replay.replayed], [3, true]);
    const again = ok(f.call('billing.set_logo', {
      baseRevision: 3, requestId: 'logo-png-again', document: { fileName: 'synthetic.png', mediaType: 'image/png' }, documentBase64: png.toString('base64'),
    }));
    assert.deepEqual([again.revision, again.data.logo.sha256], [4, digest(png)]);
    assert.ok(calls >= 1, 'the maintenance step met the denied folder');
  });
}

/**
 * Hold a real NTFS handle with no sharing on `path`, from another process, until `release` is called. Returns once the
 * handle is open, so the caller's next rename meets it.
 */
function holdNatively(path: string, signals: string) {
  const locked = join(signals, 'locked');
  const release = join(signals, 'release');
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const wait = `while (-not (Test-Path ${quote(release)})) { Start-Sleep -Milliseconds 10 }`;
  const script = [
    '$h = $null',
    `for ($i = 0; $i -lt 200 -and $null -eq $h; $i++) { try { $h = [System.IO.File]::Open(${quote(path)}, 'Open', 'ReadWrite', 'None') } catch { Start-Sleep -Milliseconds 10 } }`,
    'if ($null -eq $h) { exit 3 }',
    `New-Item -ItemType File -Path ${quote(locked)} | Out-Null`,
    wait,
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

test('native Windows: a real sharing lock on the stage is waited out, or refused with the previous logo kept and cleaned up after release', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  // Transient: the handle is released as soon as the first real rename has been refused, within the bounded retry,
  // so the same rename succeeds on a later attempt.
  const f = logoStore(t);
  const signals = mkdtempSync(join(tmpdir(), 'projects-logo-lock-'));
  t.after(() => rmSync(signals, { recursive: true, force: true }));
  const codes: string[] = [];
  let helper: ReturnType<typeof holdNatively> | undefined;
  const transient = renamesOnto(t, f.destination, (from, rename) => {
    helper ??= holdNatively(from, join(signals, 'a'));
    try {
      rename(from, f.destination);
    } catch (error) {
      codes.push((error as NodeJS.ErrnoException).code ?? 'unknown');
      if (codes.length === 1) helper.release();
      throw error;
    }
  });
  mkdirSync(join(signals, 'a'));
  const saved = ok(f.call('billing.set_logo', f.replace));
  assert.equal(saved.revision, 3);
  assert.ok(codes.length >= 1 && codes.every((code) => ['EPERM', 'EBUSY', 'EACCES'].includes(code)), JSON.stringify(codes));
  assert.equal(transient.calls(), codes.length + 1);
  await helper!.exited;
  transient.release();
  assert.deepEqual(f.stages(), []);
  t.diagnostic(`transient native rename codes: ${codes.join(',')}`);

  // Persistent: the handle outlasts every retry. The previous logo and settings stay, the held stage is kept, and
  // after release the same request saves once and the stage goes.
  const g = logoStore(t);
  const before = g.billing();
  const persistentCodes: string[] = [];
  let held: ReturnType<typeof holdNatively> | undefined;
  mkdirSync(join(signals, 'b'));
  const persistent = renamesOnto(t, g.destination, (from, rename) => {
    held ??= holdNatively(from, join(signals, 'b'));
    try {
      rename(from, g.destination);
    } catch (error) {
      persistentCodes.push((error as NodeJS.ErrnoException).code ?? 'unknown');
      throw error;
    }
  });
  logoBusy(g.call('billing.set_logo', g.replace), g.directory);
  assert.ok(persistentCodes.length === 5 && persistentCodes.every((code) => ['EPERM', 'EBUSY', 'EACCES'].includes(code)), JSON.stringify(persistentCodes));
  assert.equal(persistent.calls(), 5);
  g.previousKept(before);
  const [kept] = g.stages();
  assert.ok(kept, 'the stage Windows still holds is kept');
  held!.release();
  await held!.exited;
  persistent.release();
  const retried = ok(g.call('billing.set_logo', g.replace));
  assert.equal(retried.revision, 3);
  assert.deepEqual(g.stages(), []);
  assert.deepEqual(readFileSync(g.destination), jpeg);
  assert.deepEqual([ok(g.call('billing.set_logo', g.replace)).replayed, ok(g.call('billing.get_settings')).revision], [true, 3]);
  t.diagnostic(`persistent native rename codes: ${persistentCodes.join(',')}`);
});

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`a logo publication held by ${code} through every attempt answers 423 logo_save_busy, and the same request then saves once and replays`, (t) => {
    const f = logoStore(t);
    const before = f.billing();
    let locked = true;
    const renames = renamesOnto(t, f.destination, (from, rename) => {
      if (locked) throw sharing(`synthetic ${code} on the logo rename`, code);
      rename(from, f.destination);
    });
    logoBusy(f.call('billing.set_logo', f.replace), f.directory);
    assert.equal(renames.calls(), 5);
    f.previousKept(before);
    // Stale and validation answers keep their own codes without a publication attempt.
    const stale = f.call('billing.set_logo', { ...f.replace, requestId: 'logo-stale', baseRevision: 1 });
    assert.ok(!stale.ok && stale.error.code === 'stale_base_revision');
    const invalid = f.call('billing.set_logo', { ...f.replace, requestId: 'logo-invalid', document: { fileName: 'synthetic.jpg', mediaType: 'image/png' } });
    assert.ok(!invalid.ok && invalid.error.code === 'logo_invalid');
    assert.equal(renames.calls(), 5);
    f.previousKept(before);

    locked = false;
    const saved = ok(f.call('billing.set_logo', f.replace));
    assert.deepEqual([saved.revision, saved.replayed, saved.data.logo.sha256], [3, false, digest(jpeg)]);
    assert.equal(ok(f.call('billing.set_logo', f.replace)).replayed, true);
    assert.equal(renames.calls(), 6);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Listener maintenance: reclaiming verified logo stages without another save

/** A store with the PNG logo saved, and leftover stage-named files of each kind beside it. */
function leftovers(t: TestContext) {
  const f = logoStore(t);
  const owned = join(f.folder, `${digest(jpeg)}.${randomUUID()}.tmp`);
  const legacy = join(f.folder, `${digest(jpeg)}.tmp`);
  const wrongDigest = join(f.folder, `${digest(png)}.${randomUUID()}.tmp`);
  const unrecognized = join(f.folder, 'synthetic-notes.tmp');
  writeFileSync(owned, jpeg);
  writeFileSync(legacy, jpeg);
  writeFileSync(wrongDigest, jpeg);
  writeFileSync(unrecognized, 'synthetic');
  const saved = { billing: f.billing(), logo: readFileSync(join(f.folder, digest(png))) };
  return { f, owned, legacy, wrongDigest, unrecognized, saved };
}

test('maintenance removes only verified stages and leaves the saved logo, ledger and other files intact', (t) => {
  const { f, owned, legacy, wrongDigest, unrecognized, saved } = leftovers(t);
  assert.deepEqual(recoverLogoStages(f.directory), { removed: 2, kept: 1 });
  assert.equal(existsSync(owned), false);
  assert.equal(existsSync(legacy), false);
  assert.deepEqual(readFileSync(wrongDigest), jpeg, 'bytes that do not match the name stay');
  assert.equal(readFileSync(unrecognized, 'utf8'), 'synthetic', 'a name the app never writes is not considered');
  assert.deepEqual(f.billing(), saved.billing);
  assert.deepEqual(readFileSync(join(f.folder, digest(png))), saved.logo);
  assert.equal(ok(f.call('billing.read_logo')).bytesBase64, png.toString('base64'));
  // Nothing more to do on the next pass, and the same request still saves once and replays.
  assert.deepEqual(recoverLogoStages(f.directory), { removed: 0, kept: 1 });
  const replace = ok(f.call('billing.set_logo', f.replace));
  assert.deepEqual([replace.revision, ok(f.call('billing.set_logo', f.replace)).replayed], [3, true]);
});

test('maintenance keeps a stage Windows still holds and removes it on a later pass once released', (t) => {
  const { f, owned } = leftovers(t);
  const release = holdStageRemoval(t);
  assert.deepEqual(recoverLogoStages(f.directory), { removed: 0, kept: 3 });
  assert.deepEqual(readFileSync(owned), jpeg);
  release();
  assert.deepEqual(recoverLogoStages(f.directory), { removed: 2, kept: 1 });
  assert.equal(existsSync(owned), false);
});

test('maintenance keeps a stage replaced after its bytes were verified, and one with another link', (t) => {
  const f = logoStore(t);
  const owned = join(f.folder, `${digest(jpeg)}.${randomUUID()}.tmp`);
  writeFileSync(owned, jpeg);
  // Between the digest check and removal, the name is given to a different file with the same bytes.
  const read = fs.readFileSync;
  let swapped = false;
  const mocked = t.mock.method(fs, 'readFileSync', (path: fs.PathOrFileDescriptor, options?: unknown) => {
    const result = (read as (p: fs.PathOrFileDescriptor, o?: unknown) => Buffer | string)(path, options);
    if (!swapped && String(path) === owned) {
      swapped = true;
      // The replacement is created while the original still exists, so it is a different file on every platform
      // (an unlink then create could reuse the inode), then moved onto the stage name.
      const replacement = `${owned}.replacement`;
      writeFileSync(replacement, jpeg);
      fs.renameSync(replacement, owned);
    }
    return result;
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(recoverLogoStages(f.directory), { removed: 0, kept: 1 });
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(readFileSync(owned), jpeg);
  const otherLink = join(f.directory, 'synthetic-other-link');
  linkSync(owned, otherLink);
  assert.deepEqual(recoverLogoStages(f.directory), { removed: 0, kept: 1 });
  unlinkSync(otherLink);
  assert.deepEqual(recoverLogoStages(f.directory), { removed: 1, kept: 0 });
});

test('maintenance never reads or removes through a linked logo folder, and never throws', (t) => {
  const { f, owned } = leftovers(t);
  const outside = mkdtempSync(join(tmpdir(), 'projects-logo-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const moved = join(outside, 'billing-logos');
  fs.renameSync(f.folder, moved);
  fs.symlinkSync(moved, f.folder, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(recoverLogoStages(f.directory), { removed: 0, kept: 0 });
  assert.deepEqual(readFileSync(join(moved, basename(owned))), jpeg);
  assert.deepEqual(recoverLogoStages(join(f.directory, 'missing-directory')), { removed: 0, kept: 0 });
});
