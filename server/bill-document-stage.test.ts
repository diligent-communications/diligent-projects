import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { recoverBillDocumentStages } from './bill-document-stage.ts';
import { createDrawsStore } from './draws-store.ts';

// Bill documents (vendor bill files and signed contract copies) are staged under a per-attempt name and owned by a
// record written when the stage is created: job, length, SHA-256 and file identity. Maintenance removes a stage only
// while its own record still matches it, and nothing is read, written or removed through a link or junction.

const jobId = 'job-synthetic-1';
const bill = Buffer.from('%PDF-1.4 synthetic bill for stage custody\n');
const other = Buffer.from('%PDF-1.4 another synthetic bill\n');
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const stagePattern = /^[0-9a-f]{64}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
const recordPattern = /^\.staging-bill\+[0-9a-f-]{36}$/;

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-bill-stage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, 'bill-documents');
  const folder = join(root, jobId);
  return { directory, root, folder, store: createDrawsStore(directory) };
}

const stagesIn = (folder: string) => (existsSync(folder) ? readdirSync(folder).filter((name) => stagePattern.test(name)) : []);
const recordsIn = (root: string) => (existsSync(root) ? readdirSync(root).filter((name) => recordPattern.test(name)) : []);

/** Replace fs functions for one test, restoring them after. */
function mockFs<K extends 'renameSync' | 'rmSync' | 'readFileSync' | 'writeSync'>(t: TestContext, name: K, wrap: (real: typeof fs[K]) => typeof fs[K]) {
  const real = fs[name];
  const stub = t.mock.method(fs, name, wrap(real.bind(fs) as typeof fs[K]) as never);
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return stub.mock;
}

/**
 * Leave an app-owned stage the way Windows does: the publish is refused on every attempt and the stage cannot be
 * removed while `held()` (EBUSY on rename onto the document and on removal of a stage-named file).
 */
function holdStages(t: TestContext, folder: string, held: () => boolean) {
  mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (held() && String(to).startsWith(folder) && /^[0-9a-f]{64}$/.test(basename(String(to)))) {
      throw Object.assign(new Error('synthetic EBUSY publishing'), { code: 'EBUSY' });
    }
    return real(from, to);
  }) as typeof fs.renameSync);
  mockFs(t, 'rmSync', (real) => ((path: fs.PathLike, options?: fs.RmOptions) => {
    if (held() && stagePattern.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path, options);
  }) as typeof fs.rmSync);
}

test('an app-owned stage Windows still holds keeps its record through a restart, is reclaimed once released, and the retry and committed bytes stay intact', (t) => {
  const { directory, root, folder, store } = setup(t);
  let held = true;
  holdStages(t, folder, () => held);
  assert.throws(() => store.writeBillDocument(jobId, bill), (error) => (error as Error).message === 'document_write_busy');
  const [stage] = stagesIn(folder);
  assert.ok(stage, 'the stage is kept');
  assert.equal(recordsIn(root).length, 1, 'with its ownership record');
  const record = JSON.parse(readFileSync(join(root, recordsIn(root)[0]!), 'utf8'));
  assert.deepEqual([record.jobId, record.sha256, record.byteLength, `${record.sha256}.${record.uuid}.tmp`], [jobId, sha(bill), bill.length, stage]);

  // A restart while still held: the record matches, removal is refused, both stay.
  assert.deepEqual(recoverBillDocumentStages(directory), { removed: 0, kept: 1 });
  assert.ok(existsSync(join(folder, stage)));

  // The exact retry while the old stage is held: the target is free, so it publishes from its own stage.
  held = false;
  const stillHeld = new Set([stage]);
  mockFs(t, 'rmSync', (real) => ((path: fs.PathLike, options?: fs.RmOptions) => {
    if (stillHeld.has(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path, options);
  }) as typeof fs.rmSync);
  assert.equal(createDrawsStore(directory).writeBillDocument(jobId, bill), sha(bill));
  assert.deepEqual(readFileSync(join(folder, sha(bill))), bill);
  assert.deepEqual(stagesIn(folder), [stage], 'the held stage stays with its record');
  assert.equal(recordsIn(root).length, 1);

  stillHeld.clear();
  assert.deepEqual(recoverBillDocumentStages(directory), { removed: 1, kept: 0 });
  assert.deepEqual(readdirSync(folder), [sha(bill)]);
  assert.deepEqual(recordsIn(root), []);
  assert.equal(createDrawsStore(directory).writeBillDocument(jobId, bill), sha(bill), 'the same document again reuses the verified file');
  assert.deepEqual(readFileSync(join(folder, sha(bill))), bill);
});

test('stage-named files with no ownership record are never removed, even when their bytes match their name', (t) => {
  const { directory, folder, store } = setup(t);
  mkdirSync(folder, { recursive: true });
  const unowned = {
    [`${sha(bill)}.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp`]: bill,
    [`${sha(other)}.tmp`]: other, // the fixed-name stage of earlier versions: no provenance
    [`${sha(bill)}.tmp`]: bill,
  };
  for (const [name, bytes] of Object.entries(unowned)) writeFileSync(join(folder, name), bytes);
  assert.deepEqual(recoverBillDocumentStages(directory), { removed: 0, kept: 0 });
  assert.equal(store.writeBillDocument(jobId, other), sha(other));
  for (const [name, bytes] of Object.entries(unowned)) assert.deepEqual(readFileSync(join(folder, name)), bytes, name);
});

test('an owned stage replaced by another file with the same bytes is kept across a restart, and so is its record', (t) => {
  const { directory, root, folder, store } = setup(t);
  let held = true;
  holdStages(t, folder, () => held);
  assert.throws(() => store.writeBillDocument(jobId, bill), (error) => (error as Error).message === 'document_write_busy');
  held = false;
  const [stage] = stagesIn(folder);
  const path = join(folder, stage!);
  // Another file takes the stage name: created first, so it is a different file, then moved over it.
  writeFileSync(`${path}.replacement`, bill);
  fs.renameSync(`${path}.replacement`, path);
  assert.deepEqual(recoverBillDocumentStages(directory), { removed: 0, kept: 1 });
  assert.deepEqual(createDrawsStore(directory).writeBillDocument(jobId, other), sha(other));
  assert.deepEqual(readFileSync(path), bill, 'the replacement stays');
  assert.equal(recordsIn(root).length, 1, 'and its record keeps custody of the original identity');
});

test('a malformed, mismatched or unreadable record leaves its stage untouched; a record whose stage is gone is retired', (t) => {
  const { directory, root, folder, store } = setup(t);
  let held = true;
  holdStages(t, folder, () => held);
  assert.throws(() => store.writeBillDocument(jobId, bill), (error) => (error as Error).message === 'document_write_busy');
  held = false;
  const [stage] = stagesIn(folder);
  const [name] = recordsIn(root);
  const original = readFileSync(join(root, name!), 'utf8');
  const variants = [
    'not json',
    JSON.stringify({ ...JSON.parse(original), sha256: sha(other) }),
    JSON.stringify({ ...JSON.parse(original), jobId: 'job-other' }),
    JSON.stringify({ ...JSON.parse(original), byteLength: bill.length + 1 }),
    JSON.stringify({ ...JSON.parse(original), uuid: '00000000-0000-4000-8000-000000000000' }),
    JSON.stringify({ ...JSON.parse(original), ino: '1' }),
  ];
  for (const text of variants) {
    writeFileSync(join(root, name!), text);
    recoverBillDocumentStages(directory);
    assert.deepEqual(readFileSync(join(folder, stage!)), bill, text.slice(0, 40));
  }
  // The true record again: the stage is removed, then the record.
  writeFileSync(join(root, name!), original);
  assert.deepEqual(recoverBillDocumentStages(directory), { removed: 1, kept: 0 });
  // A record whose stage is already gone claims nothing and is retired.
  writeFileSync(join(root, name!), original);
  assert.deepEqual(recoverBillDocumentStages(directory), { removed: 1, kept: 0 });
  assert.deepEqual(recordsIn(root), []);
});

test('a linked bill-documents folder or job folder is refused on write and never entered by maintenance', (t) => {
  const { directory, root, store } = setup(t);
  const outside = mkdtempSync(join(tmpdir(), 'projects-bill-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(join(outside, jobId));
  writeFileSync(join(outside, jobId, 'unrelated.txt'), 'outside');
  symlinkSync(outside, root, 'junction');
  assert.throws(() => store.writeBillDocument(jobId, bill), (error) => (error as Error).message === 'document_write_unverified');
  assert.deepEqual(readdirSync(join(outside, jobId)), ['unrelated.txt'], 'nothing written through the link');
  assert.deepEqual(readdirSync(outside), [jobId]);
  assert.deepEqual(recoverBillDocumentStages(directory), { removed: 0, kept: 0 });

  rmSync(root);
  mkdirSync(root);
  symlinkSync(join(outside, jobId), join(root, jobId), 'junction');
  assert.throws(() => store.writeBillDocument(jobId, bill), (error) => (error as Error).message === 'document_write_unverified');
  assert.deepEqual(readdirSync(join(outside, jobId)), ['unrelated.txt']);
  assert.deepEqual(recordsIn(root), []);
});

test('a live or dangling link, a folder, or damaged bytes at the document name are refused and never replaced or read through', (t) => {
  const { folder, store } = setup(t);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, sha(bill));
  const outside = mkdtempSync(join(tmpdir(), 'projects-bill-target-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const elsewhere = join(outside, 'elsewhere.pdf');
  writeFileSync(elsewhere, bill);
  const refused = () => assert.throws(() => store.writeBillDocument(jobId, bill), (error) => (error as Error).message === 'document_write_unverified');

  symlinkSync(resolve(elsewhere), path, 'file');
  refused();
  assert.ok(fs.lstatSync(path).isSymbolicLink(), 'the live link stays');
  assert.deepEqual(readFileSync(elsewhere), bill);
  rmSync(path);

  symlinkSync(resolve(join(outside, 'missing.pdf')), path, 'file');
  refused();
  assert.ok(fs.lstatSync(path).isSymbolicLink(), 'the dangling link is not replaced');
  assert.equal(existsSync(join(outside, 'missing.pdf')), false);
  rmSync(path);

  mkdirSync(path);
  refused();
  assert.ok(fs.lstatSync(path).isDirectory());
  rmSync(path, { recursive: true });

  writeFileSync(path, 'damaged synthetic bytes');
  refused();
  assert.equal(readFileSync(path, 'utf8'), 'damaged synthetic bytes');
  assert.deepEqual(stagesIn(folder), [], 'no stage is left by a refusal');
});

test('during the publish waits a changed stage is never published, a matching winner is reused, and a different one is kept', (t) => {
  const cases: Array<{ name: string; during: (stage: string, path: string) => void; expect: 'unverified' | 'reused'; stageKept: boolean }> = [
    // The same file at the same length, holding other bytes.
    { name: 'stage bytes changed', during: (stage) => writeFileSync(stage, Buffer.alloc(bill.length, 0x41)), expect: 'unverified', stageKept: true },
    { name: 'matching winner', during: (_stage, path) => writeFileSync(path, bill), expect: 'reused', stageKept: false },
    { name: 'different winner', during: (_stage, path) => writeFileSync(path, 'another owner'), expect: 'unverified', stageKept: false },
  ];
  for (const item of cases) {
    const directory = mkdtempSync(join(tmpdir(), 'projects-bill-window-'));
    try {
      const folder = join(directory, 'bill-documents', jobId);
      const path = join(folder, sha(bill));
      let attempts = 0;
      const realRename = fs.renameSync;
      const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        if (String(to) === path) {
          attempts += 1;
          if (attempts === 1) {
            item.during(String(from), path);
            throw Object.assign(new Error('synthetic EBUSY publishing'), { code: 'EBUSY' });
          }
        }
        return realRename(from, to);
      });
      syncBuiltinESMExports();
      const store = createDrawsStore(directory);
      if (item.expect === 'reused') assert.equal(store.writeBillDocument(jobId, bill), sha(bill), item.name);
      else assert.throws(() => store.writeBillDocument(jobId, bill), (error) => (error as Error).message === 'document_write_unverified', item.name);
      stub.mock.restore();
      syncBuiltinESMExports();
      assert.equal(attempts, 1, `${item.name}: no second rename`);
      assert.equal(stagesIn(folder).length, item.stageKept ? 1 : 0, item.name);
      assert.equal(recordsIn(join(directory, 'bill-documents')).length, item.stageKept ? 1 : 0, item.name);
      if (item.name === 'different winner') assert.equal(readFileSync(path, 'utf8'), 'another owner');
      if (item.name === 'matching winner') assert.deepEqual(readFileSync(path), bill);
      if (item.name === 'stage bytes changed') assert.equal(existsSync(path), false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('a job folder swapped for a link during the publish waits is refused and nothing is published through it', (t) => {
  const { directory, folder, root } = setup(t);
  const outside = mkdtempSync(join(tmpdir(), 'projects-bill-swap-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const path = join(folder, sha(bill));
  let attempts = 0;
  mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === path) {
      attempts += 1;
      // Move the real job folder aside and put a junction to an outside folder in its place.
      real(folder, join(root, 'moved-aside'));
      symlinkSync(outside, folder, 'junction');
      throw Object.assign(new Error('synthetic EBUSY publishing'), { code: 'EBUSY' });
    }
    return real(from, to);
  }) as typeof fs.renameSync);
  assert.throws(() => createDrawsStore(directory).writeBillDocument(jobId, bill), (error) => (error as Error).message === 'document_write_unverified');
  assert.equal(attempts, 1);
  assert.deepEqual(readdirSync(outside), [], 'nothing written, published or removed through the link');
  assert.equal(stagesIn(join(root, 'moved-aside')).length, 1, 'the stage stays where it was written');
  assert.equal(recordsIn(root).length, 1, 'with its record, since its folder is no longer the job folder');
});

test('cleanup re-checks the stage after reading it: a stage swapped while it is read is kept', (t) => {
  const { root, folder, store } = setup(t);
  // The publish is refused for another reason, so this attempt gives up its stage at once.
  mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === join(folder, sha(bill))) throw Object.assign(new Error('synthetic EIO publishing'), { code: 'EIO' });
    return real(from, to);
  }) as typeof fs.renameSync);
  let reads = 0;
  mockFs(t, 'readFileSync', (real) => ((...args: Parameters<typeof fs.readFileSync>) => {
    const bytes = real(...args);
    if (stagePattern.test(basename(String(args[0])))) {
      reads += 1;
      // The cleanup's read (after the publish check's read): another file with the same bytes takes the name.
      if (reads === 2) {
        writeFileSync(`${String(args[0])}.replacement`, bill);
        fs.renameSync(`${String(args[0])}.replacement`, String(args[0]));
      }
    }
    return bytes;
  }) as typeof fs.readFileSync);
  assert.throws(() => store.writeBillDocument(jobId, bill), (error) => (error as NodeJS.ErrnoException).code === 'EIO');
  assert.equal(stagesIn(folder).length, 1, 'the replacement is not removed');
  assert.equal(recordsIn(root).length, 1, 'and the record keeps custody');
});

test('a write that stops partway removes only this attempt\'s own partial stage, leaves no record, and keeps its error', (t) => {
  const { root, folder, store } = setup(t);
  const failure = Object.assign(new Error('synthetic ENOSPC writing a stage'), { code: 'ENOSPC' });
  let writes = 0;
  mockFs(t, 'writeSync', (real) => ((fd: number, buffer: Uint8Array) => {
    writes += 1;
    // The first call writes only the first four bytes; the next one fails, leaving a partial stage.
    if (writes === 1) return real(fd, buffer, 0, 4);
    throw failure;
  }) as typeof fs.writeSync);
  assert.throws(() => store.writeBillDocument(jobId, bill), (error) => error === failure);
  assert.deepEqual(stagesIn(folder), []);
  assert.deepEqual(recordsIn(root), []);
  assert.equal(existsSync(join(folder, sha(bill))), false);
});
