import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { recoverBillDocumentStages } from './bill-document-stage.ts';
import { createDrawsStore } from './draws-store.ts';

// Unpublished bill-document stages (vendor bill files and signed contract copies) are reclaimed only when this store's
// ownership is proven: a stage name, a plain singly linked file of a bill document's size, bytes that hash to the name,
// and the same file immediately before removal. Everything else stays.

const jobId = 'job-synthetic-1';
const bill = Buffer.from('%PDF-1.4 synthetic bill for stage recovery\n');
const other = Buffer.from('%PDF-1.4 another synthetic bill\n');
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const uuid = (n: number) => `0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e${String(n).padStart(2, '0')}`;

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-bill-stage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const folder = join(directory, 'bill-documents', jobId);
  mkdirSync(folder, { recursive: true });
  return { directory, folder, store: createDrawsStore(directory) };
}

/** Make rmSync refuse the named files with EBUSY, as a Windows reader without delete sharing would, while `held()`. */
function holdRemoval(t: TestContext, names: Set<string>, held: () => boolean) {
  const remove = fs.rmSync;
  const stub = t.mock.method(fs, 'rmSync', (target: fs.PathLike, options?: fs.RmOptions) => {
    if (held() && names.has(basename(String(target)))) throw Object.assign(new Error('synthetic stage still open'), { code: 'EBUSY' });
    return remove(target, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
}

test('recovery removes only verified stages and keeps published documents, lookalikes and unrecognized files', (t) => {
  const { directory, folder } = setup(t);
  const published = join(folder, sha(bill));
  writeFileSync(published, bill);
  const files: Record<string, Buffer> = {
    [`${sha(bill)}.${uuid(1)}.tmp`]: bill, // owned, this version
    [`${sha(other)}.tmp`]: other, // owned, from the earlier fixed-name staging
    [`${sha(bill)}.${uuid(2)}.tmp`]: other, // bytes do not match the name
    [`${sha(other)}.${uuid(3)}.tmp`]: Buffer.alloc(0), // empty
    [`${sha(bill)}.not-a-uuid.tmp`]: bill, // not a stage name
    [`${sha(bill).toUpperCase()}.tmp`]: bill, // not a stage name
    'notes.tmp': bill, // a suffix alone is not ownership
  };
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(folder, name), bytes);
  // A stage-named file with a second link is not this store's single-link stage.
  writeFileSync(join(folder, 'outside-link'), other);
  linkSync(join(folder, 'outside-link'), join(folder, `${sha(other)}.${uuid(4)}.tmp`));
  // A folder that is not a job ID is not entered.
  mkdirSync(join(directory, 'bill-documents', '..odd'));
  writeFileSync(join(directory, 'bill-documents', '..odd', `${sha(bill)}.tmp`), bill);

  assert.deepEqual(recoverBillDocumentStages(directory), { removed: 2, kept: 3 });
  assert.deepEqual(readdirSync(folder).sort(), [
    sha(bill), `${sha(bill).toUpperCase()}.tmp`, `${sha(bill)}.${uuid(2)}.tmp`, `${sha(bill)}.not-a-uuid.tmp`,
    `${sha(other)}.${uuid(3)}.tmp`, `${sha(other)}.${uuid(4)}.tmp`, 'notes.tmp', 'outside-link',
  ].sort());
  assert.deepEqual(readFileSync(published), bill, 'the published document is never touched');
  assert.ok(existsSync(join(directory, 'bill-documents', '..odd', `${sha(bill)}.tmp`)));
  assert.deepEqual(recoverBillDocumentStages(directory), { removed: 0, kept: 3 }, 'a second pass changes nothing');
});

test('recovery keeps a stage replaced after its bytes were verified', (t) => {
  const { directory, folder } = setup(t);
  const stage = join(folder, `${sha(bill)}.${uuid(1)}.tmp`);
  writeFileSync(stage, bill);
  const realRead = fs.readFileSync;
  let swapped = false;
  const stub = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    const bytes = realRead(...args);
    if (!swapped && String(args[0]) === stage) {
      swapped = true;
      // Another file with the same bytes takes the name after verification: created first, then moved over it.
      writeFileSync(`${stage}.replacement`, bill);
      fs.renameSync(`${stage}.replacement`, stage);
    }
    return bytes;
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  assert.deepEqual(recoverBillDocumentStages(directory), { removed: 0, kept: 1 });
  assert.deepEqual(readFileSync(stage), bill);
});

test('recovery never enters a linked job folder or a linked bill-documents folder, and never throws', (t) => {
  const { directory } = setup(t);
  const outside = mkdtempSync(join(tmpdir(), 'projects-bill-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const outsideStage = join(outside, `${sha(bill)}.${uuid(1)}.tmp`);
  writeFileSync(outsideStage, bill);
  symlinkSync(outside, join(directory, 'bill-documents', 'job-linked'), 'junction');
  assert.deepEqual(recoverBillDocumentStages(directory), { removed: 0, kept: 0 });
  assert.deepEqual(readFileSync(outsideStage), bill);

  const linkedRoot = mkdtempSync(join(tmpdir(), 'projects-bill-root-'));
  t.after(() => rmSync(linkedRoot, { recursive: true, force: true }));
  symlinkSync(join(directory, 'bill-documents'), join(linkedRoot, 'bill-documents'), 'junction');
  writeFileSync(join(directory, 'bill-documents', jobId, `${sha(bill)}.tmp`), bill);
  assert.deepEqual(recoverBillDocumentStages(linkedRoot), { removed: 0, kept: 0 });
  assert.ok(existsSync(join(directory, 'bill-documents', jobId, `${sha(bill)}.tmp`)));
  assert.deepEqual(recoverBillDocumentStages(join(directory, 'no-such-folder')), { removed: 0, kept: 0 });
});

test('a stage Windows still holds after a refused publish is kept; a retry publishes; once released it is reclaimed and the retry replays', (t) => {
  const { directory, folder, store } = setup(t);
  const path = join(folder, sha(bill));
  let held = true;
  const realRename = fs.renameSync;
  const stages = new Set<string>();
  const rename = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === path) {
      stages.add(basename(String(from)));
      if (held) throw Object.assign(new Error('synthetic EBUSY publishing'), { code: 'EBUSY' });
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    rename.mock.restore();
    syncBuiltinESMExports();
  });
  // The stage that could not be published cannot be removed either while it is held.
  holdRemoval(t, stages, () => held);

  assert.throws(() => store.writeBillDocument(jobId, bill), (error) => (error as Error).message === 'document_write_busy');
  const [first] = [...stages];
  assert.deepEqual(readdirSync(folder), [first], 'only this attempt\'s verified stage, kept');
  assert.deepEqual(readFileSync(join(folder, first!)), bill);

  // The publish target is free again while the old stage is still held: the retry stages under its own name.
  held = false;
  const stillHeld = new Set([first!]);
  holdRemoval(t, stillHeld, () => stillHeld.size > 0);
  assert.equal(store.writeBillDocument(jobId, bill), sha(bill));
  assert.deepEqual(readdirSync(folder).sort(), [sha(bill), first!].sort(), 'the held stage stays; the document is published');
  assert.deepEqual(readFileSync(path), bill);

  // Released: the listener pass reclaims it, and the same document again is the same verified file.
  stillHeld.clear();
  assert.deepEqual(recoverBillDocumentStages(directory), { removed: 1, kept: 0 });
  assert.deepEqual(readdirSync(folder), [sha(bill)]);
  const renamesBefore = rename.mock.callCount();
  assert.equal(store.writeBillDocument(jobId, bill), sha(bill));
  assert.equal(rename.mock.callCount(), renamesBefore, 'an existing verified document is reused, not written again');
  assert.deepEqual(readFileSync(path), bill);
});

test('the next save of a job\'s documents reclaims released stages, and damaged published bytes are still refused', (t) => {
  const { folder, store } = setup(t);
  const leftover = join(folder, `${sha(other)}.${uuid(5)}.tmp`);
  writeFileSync(leftover, other);
  const lookalike = join(folder, `${sha(other)}.${uuid(6)}.tmp`);
  writeFileSync(lookalike, bill);
  assert.equal(store.writeBillDocument(jobId, bill), sha(bill));
  assert.equal(existsSync(leftover), false, 'the verified leftover went with the next save');
  assert.deepEqual(readFileSync(lookalike), bill, 'a lookalike stays');

  writeFileSync(join(folder, sha(bill)), 'damaged synthetic bytes');
  assert.throws(() => store.writeBillDocument(jobId, bill), (error) => (error as Error).message === 'document_write_unverified');
  assert.equal(readFileSync(join(folder, sha(bill)), 'utf8'), 'damaged synthetic bytes', 'never replaced');
  assert.throws(() => store.readBillDocument(jobId, sha(bill)), (error) => (error as Error).message === 'store_damaged');
});
