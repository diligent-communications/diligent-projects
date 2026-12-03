import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeGolden } from '../checks/paper-fixture.ts';
import { paperLayouts } from '../src/documents/paper-layouts.ts';
import { backupManifest } from './backup.ts';
import { paperStore } from './paper-store.ts';
import { recoverPaperScratch } from './paper-scratch.ts';

// A keep's scratch folder `paper/.staging-<sha256>-<uuid>/` is owned by the record `paper/.staging-scratch+<uuid>`,
// written once both files are flushed: folder identity, and each file's identity, length and SHA-256. Recovery removes
// only recorded, unchanged files and then the empty folder, never recursively, and never anything else.

const info = { fileName: 'synthetic.pdf', layout: paperLayouts.letterheadCheck, madeAt: '2026-01-02T03:04:05Z' };
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const scratchPattern = /^\.staging-[0-9a-f]{64}-([0-9a-f-]{36})$/;
const recordPattern = /^\.staging-scratch\+([0-9a-f-]{36})$/;

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-paper-scratch-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, paper: join(directory, 'paper'), store: paperStore(directory) };
}

const scratchIn = (paper: string) => (existsSync(paper) ? readdirSync(paper).filter((name) => scratchPattern.test(name)) : []);
const recordsIn = (paper: string) => (existsSync(paper) ? readdirSync(paper).filter((name) => recordPattern.test(name)) : []);

function mockFs<K extends 'renameSync' | 'unlinkSync' | 'writeSync'>(t: TestContext, name: K, wrap: (real: typeof fs[K]) => typeof fs[K]) {
  const real = fs[name];
  const stub = t.mock.method(fs, name, wrap(real.bind(fs) as typeof fs[K]) as never);
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
}

/**
 * Leave a keep's scratch the way Windows does: the folder rename onto the canonical paper is refused, and so is
 * removing a file inside the scratch folder, while `held()`.
 */
function holdScratch(t: TestContext, paper: string, held: () => boolean) {
  mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (held() && scratchPattern.test(basename(String(from))) && String(to).startsWith(paper)) {
      throw Object.assign(new Error('synthetic EPERM renaming a paper directory'), { code: 'EPERM' });
    }
    return real(from, to);
  }) as typeof fs.renameSync);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (held() && scratchPattern.test(basename(join(String(path), '..')))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
}

/** An owned scratch folder left by a held keep, its record, and the keep's exact bytes. */
function leaveOwnedScratch(t: TestContext, paper: string, store: ReturnType<typeof paperStore>, bytes = makeGolden()) {
  let held = true;
  holdScratch(t, paper, () => held);
  assert.throws(() => store.keep(bytes, info), (error) => (error as NodeJS.ErrnoException).code === 'EPERM');
  held = false;
  const [scratch] = scratchIn(paper);
  assert.ok(scratch);
  const uuid = scratchPattern.exec(scratch)![1];
  assert.deepEqual(recordsIn(paper), [`.staging-scratch+${uuid}`]);
  return { bytes, scratch: join(paper, scratch), record: join(paper, `.staging-scratch+${uuid}`) };
}

test('a scratch folder Windows still holds is kept through a restart, reclaimed once released, and the exact retry keeps the same PDF', (t) => {
  const { directory, paper, store } = setup(t);
  // Published and deterministic papers beside it must never be touched.
  const canonical = store.keep(Buffer.from('%PDF-1.4 canonical synthetic\n'), info);
  const invoicePair = store.keep(Buffer.from('%PDF-1.4 staged invoice synthetic\n'), info, 'invoice');
  const proposalPair = store.keep(Buffer.from('%PDF-1.4 staged proposal synthetic\n'), info, 'proposal');
  const before = readdirSync(paper).sort();

  let held = true;
  holdScratch(t, paper, () => held);
  const bytes = makeGolden();
  assert.throws(() => store.keep(bytes, info), (error) => (error as NodeJS.ErrnoException).code === 'EPERM' && /renaming a paper directory/.test((error as Error).message));
  const [scratch] = scratchIn(paper);
  assert.ok(scratch, 'the held scratch stays');
  assert.deepEqual(readdirSync(join(paper, scratch)).sort(), ['file.json', 'file.pdf']);
  assert.equal(recordsIn(paper).length, 1, 'with its owner record');

  // A restart while still held: the record matches, removal is refused, everything stays.
  assert.deepEqual(recoverPaperScratch(directory), { removed: 0, kept: 1 });
  assert.ok(existsSync(join(paper, scratch)));

  held = false;
  assert.deepEqual(recoverPaperScratch(directory), { removed: 1, kept: 0 });
  assert.deepEqual(readdirSync(paper).sort(), before, 'only the scratch folder and its record went');
  for (const [sha256, folder] of [[canonical.sha256, canonical.sha256], [invoicePair.sha256, `.staging-invoice-${invoicePair.sha256}`], [proposalPair.sha256, `.staging-proposal-${proposalPair.sha256}`]]) {
    assert.deepEqual(readdirSync(join(paper, folder!)).sort(), ['file.json', 'file.pdf'], `${folder} untouched (${sha256!.slice(0, 8)})`);
  }

  const kept = paperStore(directory).keep(bytes, info);
  assert.equal(kept.sha256, sha(bytes));
  assert.deepEqual(Buffer.from(paperStore(directory).read(kept.sha256).bytesBase64, 'base64'), Buffer.from(bytes));
  assert.deepEqual(scratchIn(paper), []);
  assert.deepEqual(recordsIn(paper), []);
});

test('a scratch folder with no owner record is never removed, even when its files are exactly a keep\'s bytes', (t) => {
  const { directory, paper, store } = setup(t);
  const bytes = makeGolden();
  store.keep(bytes, info);
  const unowned = join(paper, `.staging-${sha(bytes)}-0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f`);
  mkdirSync(unowned);
  writeFileSync(join(unowned, 'file.pdf'), bytes);
  writeFileSync(join(unowned, 'file.json'), readFileSync(join(paper, sha(bytes), 'file.json')));
  assert.deepEqual(recoverPaperScratch(directory), { removed: 0, kept: 0 });
  assert.deepEqual(readdirSync(unowned).sort(), ['file.json', 'file.pdf']);
});

test('a changed file, an unexpected file, a replaced folder or a damaged record keeps the scratch and its record', (t) => {
  const cases: Array<[string, (scratch: string, record: string, bytes: Uint8Array) => void]> = [
    ['changed PDF bytes', (scratch, _record, bytes) => writeFileSync(join(scratch, 'file.pdf'), Buffer.alloc(bytes.length, 0x41))],
    ['PDF replaced by an identical file', (scratch, _record, bytes) => {
      writeFileSync(join(scratch, 'replacement'), bytes);
      renameSync(join(scratch, 'replacement'), join(scratch, 'file.pdf'));
    }],
    ['unexpected child', (scratch) => writeFileSync(join(scratch, 'notes.txt'), 'unrelated')],
    ['folder replaced by another folder with the same files', (scratch) => {
      renameSync(scratch, `${scratch}-moved`);
      mkdirSync(scratch);
      for (const name of ['file.pdf', 'file.json']) writeFileSync(join(scratch, name), readFileSync(join(`${scratch}-moved`, name)));
    }],
    ['damaged record', (_scratch, record) => writeFileSync(record, 'not json')],
    ['record for another digest', (_scratch, record) => writeFileSync(record, readFileSync(record, 'utf8').replace(/"sha256":"[0-9a-f]{64}"/, `"sha256":"${'0'.repeat(64)}"`))],
  ];
  for (const [name, change] of cases) {
    const directory = mkdtempSync(join(tmpdir(), 'projects-paper-scratch-case-'));
    try {
      const paper = join(directory, 'paper');
      const left = leaveOwnedScratch(t, paper, paperStore(directory));
      change(left.scratch, left.record, left.bytes);
      const files = readdirSync(left.scratch).sort();
      const result = recoverPaperScratch(directory);
      assert.equal(result.removed, 0, name);
      assert.ok(existsSync(left.scratch), `${name}: scratch stays`);
      assert.deepEqual(readdirSync(left.scratch).sort(), files, `${name}: every file stays`);
      assert.ok(existsSync(left.record), `${name}: record stays`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('a linked paper folder, scratch folder or file is never entered or removed', (t) => {
  const { directory, paper, store } = setup(t);
  const left = leaveOwnedScratch(t, paper, store);
  const outside = mkdtempSync(join(tmpdir(), 'projects-paper-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));

  // The PDF inside the scratch is a link to a file elsewhere.
  writeFileSync(join(outside, 'elsewhere.pdf'), left.bytes);
  const pdf = join(left.scratch, 'file.pdf');
  renameSync(pdf, `${pdf}.aside`);
  symlinkSync(resolve(join(outside, 'elsewhere.pdf')), pdf, 'file');
  assert.equal(recoverPaperScratch(directory).removed, 0);
  assert.ok(fs.lstatSync(pdf).isSymbolicLink());
  assert.deepEqual(readFileSync(join(outside, 'elsewhere.pdf')), Buffer.from(left.bytes));
  rmSync(pdf);
  renameSync(`${pdf}.aside`, pdf);

  // The scratch folder itself is a junction to a folder elsewhere holding the same files.
  renameSync(left.scratch, join(outside, 'moved'));
  symlinkSync(join(outside, 'moved'), left.scratch, 'junction');
  assert.equal(recoverPaperScratch(directory).removed, 0);
  assert.deepEqual(readdirSync(join(outside, 'moved')).sort(), ['file.json', 'file.pdf']);
  rmSync(left.scratch);
  renameSync(join(outside, 'moved'), left.scratch);

  // The paper folder is a junction: nothing inside it is read.
  renameSync(paper, join(outside, 'paper'));
  symlinkSync(join(outside, 'paper'), paper, 'junction');
  assert.deepEqual(recoverPaperScratch(directory), { removed: 0, kept: 0 });
  assert.ok(existsSync(join(outside, 'paper', basename(left.scratch))));
});

test('a partial cleanup is finished on the next pass, and a record whose folder is gone is retired', (t) => {
  const { directory, paper, store } = setup(t);
  const left = leaveOwnedScratch(t, paper, store);
  fs.unlinkSync(join(left.scratch, 'file.pdf'));
  assert.deepEqual(recoverPaperScratch(directory), { removed: 1, kept: 0 });
  assert.equal(existsSync(left.scratch), false);
  assert.equal(existsSync(left.record), false);

  const again = leaveOwnedScratch(t, paper, paperStore(directory), Buffer.from('%PDF-1.4 another synthetic keep\n'));
  fs.unlinkSync(join(again.scratch, 'file.pdf'));
  fs.unlinkSync(join(again.scratch, 'file.json'));
  fs.rmdirSync(again.scratch);
  assert.deepEqual(recoverPaperScratch(directory), { removed: 1, kept: 0 });
  assert.deepEqual(recordsIn(paper), []);
});

test('a keep whose write stops partway removes only its own files and folder, writes no record, and keeps its error', (t) => {
  const { paper, store } = setup(t);
  const failure = Object.assign(new Error('synthetic ENOSPC writing paper'), { code: 'ENOSPC' });
  let writes = 0;
  mockFs(t, 'writeSync', (real) => ((fd: number, buffer: Uint8Array) => {
    writes += 1;
    // The PDF is written whole; the metadata write stops after four bytes, then fails.
    if (writes === 1) return real(fd, buffer, 0, buffer.length);
    if (writes === 2) return real(fd, buffer, 0, 4);
    throw failure;
  }) as typeof fs.writeSync);
  assert.throws(() => store.keep(makeGolden(), info), (error) => error === failure);
  assert.deepEqual(scratchIn(paper), []);
  assert.deepEqual(recordsIn(paper), []);
});

test('backups leave out the scratch folder and its owner record', (t) => {
  const { directory, paper, store } = setup(t);
  store.keep(Buffer.from('%PDF-1.4 canonical synthetic\n'), info);
  const left = leaveOwnedScratch(t, paper, store);
  const manifest = backupManifest(directory, '2026-12-03T00:00:00.000Z');
  const archived = JSON.stringify([manifest.entries, manifest.unclaimed]);
  assert.equal(archived.includes('.staging-'), false, 'neither is archived or carried as unclaimed');
  assert.ok(manifest.leftOut.includes(`paper/${basename(left.scratch)}`), 'the scratch folder is listed as left out');
  assert.ok(manifest.leftOut.includes(`paper/${basename(left.record)}`), 'and so is its record');
});
