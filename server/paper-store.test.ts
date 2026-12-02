import assert from 'node:assert/strict';
import fs, { mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeGolden } from '../checks/paper-fixture.ts';
import { paperLayouts } from '../src/documents/paper-layouts.ts';
import { OperationFailure } from './catalog.ts';
import { httpStatus } from './operations.ts';
import { paperStore } from './paper-store.ts';

test('kept PDFs deduplicate, reprint byte for byte and refuse missing or damaged bytes', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'projects-paper-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = paperStore(folder);
  const bytes = makeGolden();
  const info = { fileName: 'sample.pdf', layout: paperLayouts.letterheadCheck, madeAt: '2026-01-02T03:04:05Z' };
  const kept = store.keep(bytes, info);
  assert.deepEqual(store.keep(bytes, { ...info, madeAt: '2026-02-02T00:00:00Z' }), kept);
  assert.deepEqual(readdirSync(join(folder, 'paper')), [kept.sha256]);
  const file = store.read(kept.sha256);
  assert.deepEqual(Buffer.from(file.bytesBase64, 'base64'), Buffer.from(bytes));
  assert.deepEqual(file.layout, info.layout);
  assert.equal(kept.madeAt, info.madeAt);

  function check(error: unknown) {
    assert.ok(error instanceof OperationFailure);
    assert.equal(error.code, 'paper_file_damaged');
    assert.equal(error.details?.sha256, kept.sha256);
    assert.ok(error.message.includes(kept.sha256));
    assert.equal(httpStatus({ ok: false, operation: 'paper.letterhead', error }), 500);
    return true;
  }

  const path = join(folder, 'paper', kept.sha256, 'file.pdf');
  writeFileSync(path, Uint8Array.from(bytes, (value) => value ^ 1));
  assert.throws(() => store.read(kept.sha256), check);
  assert.throws(() => store.keep(bytes, info), check);
  unlinkSync(path);
  assert.throws(() => store.read(kept.sha256), check);
  assert.deepEqual(readdirSync(join(folder, 'paper', kept.sha256)), ['file.json']);
});

test('kept paper preserves its busy refusal when its abandoned directory cannot be cleaned', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'projects-paper-busy-'));
  const store = paperStore(folder);
  const bytes = makeGolden();
  const info = { fileName: 'sample.pdf', layout: paperLayouts.letterheadCheck, madeAt: '2026-01-02T03:04:05Z' };
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  let locked: string | undefined;
  let cleanupBlocked = true;
  t.mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
    if (!locked || source === locked) {
      locked = String(source);
      throw Object.assign(new Error('busy paper'), { code: 'EPERM' });
    }
    return rename(source, target);
  });
  t.mock.method(fs, 'unlinkSync', (path: fs.PathLike) => {
    if (cleanupBlocked && path === join(locked ?? folder, 'file.pdf')) throw new Error('busy cleanup');
    return unlink(path);
  });
  t.mock.method(Atomics, 'wait', () => 'timed-out');
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(folder, { recursive: true, force: true });
  });
  assert.throws(() => store.keep(bytes, info), { code: 'store_busy' });
  assert.equal(readdirSync(join(folder, 'paper')).length, 1);
  const kept = store.keep(bytes, info);
  assert.equal(readdirSync(join(folder, 'paper')).length, 2);
  cleanupBlocked = false;
  assert.deepEqual(store.keep(bytes, info), kept);
  assert.deepEqual(readdirSync(join(folder, 'paper')), [kept.sha256]);
});
